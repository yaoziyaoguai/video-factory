#!/usr/bin/env python3
"""Offline unit & local-UDS integration tests for `scripts/flow_browser_api.py`.

Zero network calls, zero real Chromium, zero credit spend. Verifies:
- Real local Unix Domain Socket HTTP/1.1 transport (0 TCP listeners)
- Live quote persistence, multi-output total credits, strict credit-unit separation, and quote-unavailable / auth_required gates
- Single-account serialization across `flow_video` and `flow_music`
- Pre-click durable write (`submitting`) + idempotent `POST /tasks` + crash/disconnect recovery via `GET /tasks/{attemptId}` ONLY (never double-clicks)
- Safe cancel without resubmission or false refund claim
- Media verification via `ultra_media_common.verify_media_file`, SHA-256 `X-Media-Sha256` streaming, tamper detection, and path-traversal protection
- Zero leakage of raw upstream error text, signed URLs, or non-opaque task IDs
"""

from __future__ import annotations

import base64
import http.client
import io
import json
import pathlib
import shutil
import socket
import sqlite3
import struct
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from typing import Any
from unittest import mock

REPO_ROOT = pathlib.Path(__file__).resolve().parents[1]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))

import scripts.flow_browser_api as api  # noqa: E402
import scripts.flow_browser_contract as contract  # noqa: E402
from scripts.ultra_media_common import TaskLedger, sha256_bytes, sha256_file  # noqa: E402


class _UnixHttpConnection(http.client.HTTPConnection):
    def __init__(self, socket_path: pathlib.Path, timeout: float = 30.0) -> None:
        super().__init__("localhost", timeout=timeout)
        self._socket_path = str(socket_path)

    def connect(self) -> None:
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        sock.settimeout(self.timeout)
        sock.connect(self._socket_path)
        self.sock = sock


def uds_request(
    socket_path: pathlib.Path,
    method: str,
    route: str,
    body: dict[str, Any] | None = None,
    timeout: float = 30.0,
) -> tuple[int, dict[str, str], bytes]:
    conn = _UnixHttpConnection(socket_path, timeout=timeout)
    try:
        headers: dict[str, str] = {"Accept": "application/json"}
        payload: bytes | None = None
        if body is not None:
            payload = json.dumps(body).encode("utf-8")
            headers["Content-Type"] = "application/json"
            headers["Content-Length"] = str(len(payload))
        conn.request(method, route, body=payload, headers=headers)
        resp = conn.getresponse()
        data = resp.read()
        resp_headers = {k.lower(): v for k, v in resp.getheaders()}
        return resp.status, resp_headers, data
    finally:
        conn.close()


def uds_binary_request(
    socket_path: pathlib.Path,
    method: str,
    route: str,
    meta: dict[str, Any],
    raw_media: bytes,
    *,
    metadata_length_override: int | None = None,
    content_length_override: int | None = None,
    content_type: str = "application/octet-stream",
    timeout: float = 30.0,
) -> tuple[int, dict[str, str], bytes]:
    conn = _UnixHttpConnection(socket_path, timeout=timeout)
    try:
        meta_bytes = json.dumps(meta, ensure_ascii=False).encode("utf-8")
        payload = meta_bytes + raw_media
        headers: dict[str, str] = {
            "Accept": "application/json",
            "Content-Type": content_type,
            "Content-Length": str(len(payload) if content_length_override is None else content_length_override),
            "X-Frame-Metadata-Length": str(len(meta_bytes) if metadata_length_override is None else metadata_length_override),
        }
        conn.request(method, route, body=payload, headers=headers)
        resp = conn.getresponse()
        data = resp.read()
        resp_headers = {k.lower(): v for k, v in resp.getheaders()}
        return resp.status, resp_headers, data
    finally:
        conn.close()


def make_test_mp4(dest: pathlib.Path, *, duration_s: int | float = 1, color: str = "teal", fps: int | None = None) -> pathlib.Path:
    ffmpeg = shutil.which("ffmpeg")
    if ffmpeg:
        rate = fps if fps is not None else (4 if isinstance(duration_s, int) else 25)
        subprocess.run(
            [
                ffmpeg, "-y", "-hide_banner", "-loglevel", "error",
                "-f", "lavfi", "-i", f"color=c={color}:s=320x180:r={rate}:d={duration_s}",
                "-f", "lavfi", "-i", f"sine=frequency=330:duration={duration_s}",
                "-map", "0:v", "-map", "1:a",
                "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac",
                str(dest),
            ],
            check=True,
        )
    else:
        dest.write_bytes(b"\x00\x00\x00\x18ftypmp42\x00\x00\x00\x00mp42isom" + b"\x00" * 64)
    return dest


def make_test_wav(dest: pathlib.Path) -> pathlib.Path:
    # Minimal valid 48kHz stereo 16-bit PCM RIFF WAVE (0.2s) — passes both magic check and ffprobe.
    sample_rate = 48000
    channels = 2
    bits_per_sample = 16
    num_samples = 9600
    pcm = b"\x00\x00" * (num_samples * channels)
    byte_rate = sample_rate * channels * (bits_per_sample // 8)
    block_align = channels * (bits_per_sample // 8)
    riff_size = 36 + len(pcm)
    header = struct.pack(
        "<4sI4s4sIHHIIHH4sI",
        b"RIFF", riff_size, b"WAVE",
        b"fmt ", 16, 1, channels, sample_rate, byte_rate, block_align, bits_per_sample,
        b"data", len(pcm),
    )
    dest.write_bytes(header + pcm)
    return dest


def make_test_png(dest: pathlib.Path) -> pathlib.Path:
    ffmpeg = shutil.which("ffmpeg")
    if ffmpeg:
        subprocess.run(
            [
                ffmpeg, "-y", "-hide_banner", "-loglevel", "error",
                "-f", "lavfi", "-i", "color=c=navy:s=64x64:d=1",
                "-frames:v", "1", str(dest),
            ],
            check=True,
        )
    else:
        dest.write_bytes(b"\x89PNG\r\n\x1a\n" + b"\x00" * 48)
    return dest


class FakeUiDriver:
    """Controllable in-memory test double implementing `api.FlowUiDriver`."""

    def __init__(self, video_src: pathlib.Path, wav_src: pathlib.Path) -> None:
        self.video_src = video_src
        self.wav_src = wav_src
        self.quote_calls: list[api.UiQuoteRequest] = []
        self.submit_calls: list[api.UiSubmitRequest] = []
        self.query_calls: list[api.UiQueryRequest] = []
        self.cancel_calls: list[api.UiCancelRequest] = []
        self.active_driver_ops = 0
        self.max_concurrent_driver_ops = 0
        self._guard = threading.Lock()
        self.quote_handler: Any = None
        self.submit_handler: Any = None
        self.query_handler: Any = None
        self.cancel_handler: Any = None

    def _enter(self) -> None:
        with self._guard:
            self.active_driver_ops += 1
            if self.active_driver_ops > self.max_concurrent_driver_ops:
                self.max_concurrent_driver_ops = self.active_driver_ops

    def _leave(self) -> None:
        with self._guard:
            self.active_driver_ops -= 1

    def quote(self, req: api.UiQuoteRequest) -> api.UiQuoteResult:
        self._enter()
        try:
            self.quote_calls.append(req)
            if self.quote_handler:
                return self.quote_handler(req)
            is_video = req.channel == "flow_video"
            return api.UiQuoteResult(
                channel=req.channel,
                credits=20 if is_video else 10,
                unit=contract.VIDEO_CREDIT_UNIT if is_video else contract.MUSIC_CREDIT_UNIT,
                output_count=req.output_count,
                parameters={**req.parameters, "outputCount": req.output_count},
                observed_balance=1000 if is_video else 600,
                expires_at="2026-12-03T18:00:00Z",
            )
        finally:
            self._leave()

    def submit(self, req: api.UiSubmitRequest) -> api.UiTaskResult:
        self._enter()
        try:
            self.submit_calls.append(req)
            if self.submit_handler:
                return self.submit_handler(req)
            src = self.video_src if req.channel == "flow_video" else self.wav_src
            ext = ".mp4" if req.channel == "flow_video" else ".wav"
            dest = req.output_dir / f"raw{ext}"
            shutil.copy2(src, dest)
            return api.UiTaskResult(
                state="succeeded",
                task_id=f"ui-{req.attempt_id}",
                credits_quoted=req.max_credits,
                credits_spent=req.max_credits,
                observed_balance_before=1000 if req.channel == "flow_video" else 600,
                observed_balance_after=(1000 if req.channel == "flow_video" else 600) - req.max_credits,
                media_path=dest,
            )
        finally:
            self._leave()

    def query(self, req: api.UiQueryRequest) -> api.UiTaskResult:
        self._enter()
        try:
            self.query_calls.append(req)
            if self.query_handler:
                return self.query_handler(req)
            src = self.video_src if req.channel == "flow_video" else self.wav_src
            ext = ".mp4" if req.channel == "flow_video" else ".wav"
            dest = req.output_dir / f"recovered{ext}"
            shutil.copy2(src, dest)
            return api.UiTaskResult(
                state="succeeded",
                task_id=req.task_id or f"ui-{req.attempt_id}",
                credits_spent=20 if req.channel == "flow_video" else 10,
                media_path=dest,
            )
        finally:
            self._leave()

    def cancel(self, req: api.UiCancelRequest) -> api.UiTaskResult:
        self._enter()
        try:
            self.cancel_calls.append(req)
            if self.cancel_handler:
                return self.cancel_handler(req)
            return api.UiTaskResult(
                state="cancelled",
                task_id=req.task_id,
                code="CANCEL_UNSAFE",
                not_submitted=False,
            )
        finally:
            self._leave()


class FlowVideoDurationTests(unittest.TestCase):
    def test_duration_is_frozen_across_quote_submit_and_replay(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            driver = FakeUiDriver(root / "unused.mp4", root / "unused.wav")
            driver.submit_handler = lambda req: api.UiTaskResult(state="submitted", task_id=f"ui-{req.attempt_id}")
            driver.query_handler = lambda req: api.UiTaskResult(state="submitted", task_id=req.task_id)
            service = api.FlowBrowserApiService(
                ledger=TaskLedger(root / "tasks.db"), driver=driver, media_root=root / "media",
                clock=lambda: "2026-12-03T17:50:00Z",
            )
            params = {"aspectRatio": "16:9", "resolution": "720p", "audioMode": "native"}
            body = {"channel": "flow_video", "modelId": "omni-flash-1.2", "prompt": "河面上的纸船", "outputCount": 1}
            for duration in (5, 14, 16, 20, 120, 0, True, "15", 15.0, None):
                with self.subTest(duration=duration), self.assertRaises(api.ApiHttpError) as err:
                    service.handle_quote({**body, "parameters": {**params, "durationSeconds": duration}})
                invalid = type(duration) is not int or duration <= 0
                self.assertEqual((err.exception.status, err.exception.code, err.exception.not_submitted),
                                 (400, "INVALID_INPUT", True) if invalid else (422, "CAPABILITY_UNAVAILABLE", True))
            self.assertFalse(driver.quote_calls)
            for duration in (15, 8):
                request = {**body, "parameters": {**params, "durationSeconds": duration}}
                _, quote = service.handle_quote(request)
                self.assertEqual(quote["parameters"]["durationSeconds"], duration)
                task = {**request, "attemptId": f"duration-{duration}", "quoteId": quote["quoteId"],
                        "unit": quote["unit"], "maxCredits": quote["credits"]}
                self.assertEqual(service.handle_create_task(task)[0], 202)
                self.assertEqual(service.handle_create_task(task)[0], 200)
                with self.assertRaises(api.ApiHttpError) as conflict:
                    service.handle_create_task({**task, "parameters": {**params, "durationSeconds": 8 if duration == 15 else 15}})
                self.assertEqual(conflict.exception.code, "CONFLICT")
            for calls in (driver.quote_calls, driver.submit_calls, driver.query_calls):
                self.assertEqual([r.parameters["durationSeconds"] for r in calls], [15, 8])


class FlowLegacyBillingTests(unittest.TestCase):
    def test_terminal_get_preserves_legacy_ledger_bytes(self) -> None:
        # 纸帆船成功单的费用字段；旧 staged 恢复只留下了生成前余额。
        for label, spent, balances in (
            ("paper-sailboat", 24, {"observedBalanceBefore": 25050}),
            ("quote-only", 24, {}),
            ("different-spend", 7, {"observedBalanceBefore": 25050, "observedBalanceAfter": 25043,
                                    "observedBalanceDelta": -7}),
        ):
            with self.subTest(label=label), tempfile.TemporaryDirectory() as tmp:
                root = pathlib.Path(tmp)
                media = make_test_mp4(root / "output.mp4")
                ledger = TaskLedger(root / "tasks.db")
                driver = FakeUiDriver(media, root / "unused.wav")
                service = api.FlowBrowserApiService(ledger=ledger, driver=driver, media_root=root / "media")
                ledger.create_or_get(
                    task_id=label, kind="flow_video", idempotency_key=f"flow-attempt:{label}",
                    request={}, external_meta={"unit": contract.VIDEO_CREDIT_UNIT, "notSubmitted": False,
                                               "creditsQuoted": 24, "creditsSpent": spent, **balances},
                )
                digest = sha256_file(media)
                ledger.update(label, status="succeeded", external_id="tile-1", local_file=media, file_sha256=digest)
                original = ledger.db_path.read_bytes()
                for _ in range(2):
                    self.assertEqual(service.handle_get_task(label), (200, {
                        "state": "succeeded", "channel": "flow_video", "unit": contract.VIDEO_CREDIT_UNIT,
                        "attemptId": label, "taskId": "tile-1", "mediaSha256": digest,
                        "notSubmitted": False, "creditsQuoted": 24, **balances,
                    }))
                self.assertEqual(ledger.db_path.read_bytes(), original)
                self.assertEqual(driver.query_calls, [])
                self.assertEqual(driver.submit_calls, [])

    def test_recovery_does_not_persist_unattributed_driver_spend(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            driver = FakeUiDriver(make_test_mp4(root / "sample.mp4"), root / "unused.wav")
            ledger = TaskLedger(root / "tasks.db")
            for attempt, historical_cost in (("quote-only", {}), ("dirty", {"creditsSpent": 24})):
                ledger.create_or_get(
                    task_id=attempt, kind="flow_video", idempotency_key=f"flow-attempt:{attempt}",
                    request={"modelId": "omni-flash-1.2", "parameters": {}},
                    external_meta={"unit": contract.VIDEO_CREDIT_UNIT, "creditsQuoted": 24, **historical_cost},
                )
                ledger.update(attempt, status="unknown")
                service = api.FlowBrowserApiService(ledger=ledger, driver=driver, media_root=root / "media")
                status, reply = service.handle_get_task(attempt)
                self.assertEqual((status, reply["state"], reply["creditsQuoted"]), (200, "succeeded", 24))
                self.assertNotIn("creditsSpent", reply)
                self.assertEqual(service.handle_get_task(attempt), (status, reply))
                meta = ledger.get(attempt)["external_meta"]
                if historical_cost:
                    self.assertEqual(meta["creditsSpent"], 24)
                else:
                    self.assertNotIn("creditsSpent", meta)
            self.assertEqual([req.attempt_id for req in driver.query_calls], ["quote-only", "dirty"])
            self.assertEqual(driver.submit_calls, [])


class FlowBrowserApiTests(unittest.TestCase):
    _shared_tmp: pathlib.Path
    _shared_video: pathlib.Path
    _shared_wav: pathlib.Path
    _shared_png: pathlib.Path

    @classmethod
    def setUpClass(cls) -> None:
        cls._shared_tmp = pathlib.Path(tempfile.mkdtemp(prefix="flow-api-fixtures-"))
        cls._shared_video = make_test_mp4(cls._shared_tmp / "sample.mp4")
        cls._shared_wav = make_test_wav(cls._shared_tmp / "sample.wav")
        cls._shared_png = make_test_png(cls._shared_tmp / "first-frame.png")

    @classmethod
    def tearDownClass(cls) -> None:
        shutil.rmtree(cls._shared_tmp, ignore_errors=True)

    def setUp(self) -> None:
        self.tmp = pathlib.Path(tempfile.mkdtemp(prefix="flow-api-test-"))
        self.video_file = self._shared_video
        self.wav_file = self._shared_wav
        self.png_file = self._shared_png

        self.now = "2026-12-03T14:00:00Z"
        self.state_dir = self.tmp / "state"
        self.media_root = self.state_dir / "media"
        self.socket_path = self.tmp / "flow.sock"
        self.ledger = TaskLedger(self.state_dir / "tasks.db")
        self.driver = FakeUiDriver(self.video_file, self.wav_file)
        self.service = api.FlowBrowserApiService(
            ledger=self.ledger,
            driver=self.driver,
            media_root=self.media_root,
            clock=lambda: self.now,
        )
        self.server = api.FlowBrowserUdsServer(
            socket_path=self.socket_path,
            service=self.service,
            socket_mode=0o600,
        )
        self.server.start_background()

    def tearDown(self) -> None:
        self.server.close()
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_health_and_unknown_routes_rejected(self) -> None:
        status, _, body = uds_request(self.socket_path, "GET", "/health")
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body), {"status": "ok", "transport": "unix"})

        # 不提供任意 URL/脚本/浏览器控制接口
        for bad_route in ("/eval", "/navigate", "/cdp", "/tasks/att-1/eval"):
            status, _, body = uds_request(self.socket_path, "POST", bad_route, {"url": "https://example.com"})
            self.assertEqual(status, 404)
            self.assertEqual(json.loads(body)["code"], "INVALID_INPUT")

    def test_unknown_route_drains_body_before_404_without_broken_pipe(self) -> None:
        # 回归：404 前未读完请求体就关闭 UDS，macOS 客户端写入时偶发 BrokenPipeError（Errno 32）
        padded = {"url": "https://example.com", "pad": "x" * (48 * 1024)}
        for _ in range(30):
            for bad_route in ("/eval", "/navigate", "/cdp", "/tasks/att-1/eval"):
                status, _, body = uds_request(self.socket_path, "POST", bad_route, padded)
                self.assertEqual(status, 404)
                self.assertEqual(json.loads(body)["code"], "INVALID_INPUT")

        # 超出排空上限：不读请求体，直接 413 并关闭连接
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
            sock.settimeout(10.0)
            sock.connect(str(self.socket_path))
            oversized = api.MAX_UNKNOWN_ROUTE_BODY_BYTES + 1
            sock.sendall(f"POST /eval HTTP/1.1\r\nHost: localhost\r\nContent-Length: {oversized}\r\n\r\n".encode("ascii"))
            resp = http.client.HTTPResponse(sock)
            resp.begin()
            self.assertEqual(resp.status, 413)
            self.assertEqual(json.loads(resp.read())["code"], "INVALID_INPUT")
            self.assertEqual(resp.getheader("Connection"), "close")

    def test_video_duration_single_shot_and_legacy(self) -> None:
        def video_body(duration: Any) -> dict[str, Any]:
            return {
                "channel": "flow_video",
                "modelId": "omni-flash-1.2",
                "prompt": "海岸夕阳",
                "parameters": {"durationSeconds": duration, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "native"},
                "outputCount": 1,
            }

        # 单镜契约以外的正整数在驱动调用前拒绝。
        for duration in (5, 10, 7, 14, 16):
            status, _, raw = uds_request(self.socket_path, "POST", "/quote", video_body(duration))
            self.assertEqual(status, 422, msg=f"durationSeconds={duration!r}")
            err = json.loads(raw)
            self.assertEqual(err["code"], "CAPABILITY_UNAVAILABLE")
            self.assertIs(err["notSubmitted"], True)

        # 类型非法或非正数 -> 400 INVALID_INPUT
        for duration in (0, -8, "8", 8.0, True, None):
            status, _, raw = uds_request(self.socket_path, "POST", "/quote", video_body(duration))
            self.assertEqual(status, 400, msg=f"durationSeconds={duration!r}")
            err = json.loads(raw)
            self.assertEqual(err["code"], "INVALID_INPUT")
            self.assertIs(err["notSubmitted"], True)
        self.assertEqual(len(self.driver.quote_calls), 0)

        # 提交路径同样前置拦截 5 秒，绝不调用 driver.submit
        status, _, raw = uds_request(
            self.socket_path,
            "POST",
            "/tasks",
            {
                **video_body(5),
                "attemptId": "att-five-seconds",
                "quoteId": "qt-five-seconds",
                "maxCredits": 24,
                "unit": contract.VIDEO_CREDIT_UNIT,
            },
        )
        self.assertEqual(status, 422)
        err = json.loads(raw)
        self.assertEqual(err["code"], "CAPABILITY_UNAVAILABLE")
        self.assertIs(err["notSubmitted"], True)
        self.assertEqual(len(self.driver.submit_calls), 0)

        for duration in (15, 8):
            status, _, raw = uds_request(self.socket_path, "POST", "/quote", video_body(duration))
            self.assertEqual(status, 200)
            self.assertEqual(json.loads(raw)["parameters"]["durationSeconds"], duration)
        self.assertEqual(len(self.driver.quote_calls), 2)

    def test_unpriced_music_requires_explicit_null_and_single_use(self) -> None:
        request = {"channel": "flow_music", "modelId": "flow-lyria", "prompt": "Sunrise",
                   "parameters": {"format": "wav", "instrumental": True}, "outputCount": 1}
        self.driver.quote_handler = lambda req: api.UiQuoteResult(
            req.channel, None, contract.MUSIC_CREDIT_UNIT, 1, req.parameters, observed_balance=600,
        )
        status, _, raw = uds_request(self.socket_path, "POST", "/quote", request)
        self.assertEqual(status, 200)
        quote = json.loads(raw)
        self.assertIsNone(quote["credits"])
        body = {**request, "parameters": quote["parameters"], "unit": quote["unit"],
                "attemptId": "att-music-new", "quoteId": quote["quoteId"]}
        for changes in ({}, {"maxCredits": 0}, {"maxCredits": 600}, {"maxCredits": "null"}):
            with self.subTest(changes=changes):
                self.assertIn(uds_request(self.socket_path, "POST", "/tasks", {**body, **changes})[0], (400, 422))
        self.assertEqual(len(self.driver.submit_calls), 0)
        self.driver.submit_handler = lambda req: api.UiTaskResult(
            state="submitted", task_id="music-paid-once", observed_balance_before=600,
        )
        body["maxCredits"] = None
        status, _, raw = uds_request(self.socket_path, "POST", "/tasks", body)
        self.assertIn(status, (200, 202))
        self.assertIsNone(json.loads(raw).get("creditsQuoted"))
        self.assertIsNone(self.driver.submit_calls[0].max_credits)
        self.assertEqual(uds_request(self.socket_path, "POST", "/tasks", {**body, "attemptId":"att-replay"})[0], 409)
        self.assertEqual(len(self.driver.submit_calls), 1)
        for channel, balance, count in (("flow_video", 600, 1), ("flow_music", 0, 1), ("flow_music", None, 1), ("flow_music", 600, 2)):
            self.driver.quote_handler = lambda req: api.UiQuoteResult(
                req.channel, None, contract.CHANNEL_TO_UNIT[channel], count, req.parameters, observed_balance=balance,
            )
            self.assertEqual(uds_request(self.socket_path, "POST", "/quote", request if channel == "flow_music" else {
                "channel": channel, "modelId": "omni-flash-1.2", "prompt": "Sunrise", "parameters": {
                    "durationSeconds": 8, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "none"},
            })[0], 422)

    def test_quote_gates_multi_output_and_no_raw_error_leakage(self) -> None:
        # 0. 已退役/泛化占位模型 `flow-veo` 与单步 `1080p` 必须直接前置拦截，零驱动调用
        status, _, raw = uds_request(
            self.socket_path,
            "POST",
            "/quote",
            {
                "channel": "flow_video",
                "modelId": "flow-veo",
                "prompt": "海岸夕阳",
                "parameters": {"durationSeconds": 8, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "native"},
                "outputCount": 1,
            },
        )
        self.assertEqual(status, 422)
        retired_err = json.loads(raw)
        self.assertEqual(retired_err["code"], "CAPABILITY_UNAVAILABLE")
        self.assertIs(retired_err["notSubmitted"], True)
        self.assertEqual(len(self.driver.quote_calls), 0)

        status, _, raw = uds_request(
            self.socket_path,
            "POST",
            "/quote",
            {
                "channel": "flow_video",
                "modelId": "omni-flash-1.2",
                "prompt": "海岸夕阳",
                "parameters": {"durationSeconds": 8, "aspectRatio": "16:9", "resolution": "1080p", "audioMode": "native"},
                "outputCount": 1,
            },
        )
        self.assertEqual(status, 400)
        res_err = json.loads(raw)
        self.assertEqual(res_err["code"], "INVALID_INPUT")
        self.assertIs(res_err["notSubmitted"], True)
        self.assertEqual(len(self.driver.quote_calls), 0)

        # 1. AUTH_REQUIRED -> 401 + auth_required，且绝不泄露内部文本
        def fail_auth(_req: api.UiQuoteRequest) -> api.UiQuoteResult:
            raise api.UiDriverError("AUTH_REQUIRED", not_submitted=True)

        self.driver.quote_handler = fail_auth
        status, _, raw = uds_request(
            self.socket_path,
            "POST",
            "/quote",
            {
                "channel": "flow_video",
                "modelId": "omni-flash-1.2",
                "prompt": "海岸夕阳",
                "parameters": {"durationSeconds": 8, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "native"},
                "outputCount": 1,
            },
        )
        self.assertEqual(status, 401)
        data = json.loads(raw)
        self.assertEqual(data["code"], "AUTH_REQUIRED")
        self.assertEqual(data["state"], "auth_required")
        self.assertNotIn("message", data)

        # 2. QUOTE_UNAVAILABLE（音乐套餐约数不可折算）-> 422 + quote_unavailable
        def fail_quote_unavailable(_req: api.UiQuoteRequest) -> api.UiQuoteResult:
            raise api.UiDriverError("QUOTE_UNAVAILABLE", not_submitted=True)

        self.driver.quote_handler = fail_quote_unavailable
        status, _, raw = uds_request(
            self.socket_path,
            "POST",
            "/quote",
            {
                "channel": "flow_music",
                "modelId": "flow-lyria",
                "prompt": "温暖钢琴纯音乐",
                "parameters": {"format": "wav", "instrumental": True},
                "outputCount": 1,
            },
        )
        self.assertEqual(status, 422)
        data = json.loads(raw)
        self.assertEqual(data["code"], "QUOTE_UNAVAILABLE")
        self.assertEqual(data["state"], "quote_unavailable")

        # 3. 驱动意外抛带签名 URL 的普通异常 -> 只映射为固定 BROWSER_UNAVAILABLE，零原文泄漏
        def boom_with_secret(_req: api.UiQuoteRequest) -> api.UiQuoteResult:
            raise RuntimeError("https://storage.googleapis.com/x?X-Goog-Signature=TOPSECRET_LEAK")

        self.driver.quote_handler = boom_with_secret
        status, _, raw = uds_request(
            self.socket_path,
            "POST",
            "/quote",
            {
                "channel": "flow_video",
                "modelId": "omni-flash-1.2",
                "prompt": "海岸夕阳",
                "parameters": {"durationSeconds": 8, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "native"},
                "outputCount": 1,
            },
        )
        self.assertEqual(status, 503)
        self.assertNotIn(b"TOPSECRET_LEAK", raw)
        self.assertNotIn(b"storage.googleapis.com", raw)
        self.assertEqual(json.loads(raw)["code"], "BROWSER_UNAVAILABLE")

        # 4. 官方页面一次固定返回 2 份、总价 40 flow_video_credits -> 如实返回 outputCount=2 & credits=40
        def fixed_pair(req: api.UiQuoteRequest) -> api.UiQuoteResult:
            return api.UiQuoteResult(
                channel=req.channel,
                credits=40,
                unit=contract.VIDEO_CREDIT_UNIT,
                output_count=2,
                parameters={**req.parameters, "outputCount": 2},
                observed_balance=880,
                expires_at="2026-12-03T14:15:00Z",
            )

        self.driver.quote_handler = fixed_pair
        status, _, raw = uds_request(
            self.socket_path,
            "POST",
            "/quote",
            {
                "channel": "flow_video",
                "modelId": "omni-flash-1.2",
                "prompt": "山谷云海",
                "parameters": {"durationSeconds": 8, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "native"},
                "outputCount": 1,
            },
        )
        self.assertEqual(status, 200)
        q = json.loads(raw)
        self.assertEqual(q["credits"], 40)
        self.assertEqual(q["outputCount"], 2)
        self.assertEqual(q["parameters"]["outputCount"], 2)
        self.assertEqual(q["unit"], contract.VIDEO_CREDIT_UNIT)

        # 用高于实价上限外的 maxCredits=30 提交 -> PRICE_EXCEEDED + notSubmitted=true，不调用 driver.submit
        status, _, raw = uds_request(
            self.socket_path,
            "POST",
            "/tasks",
            {
                "attemptId": "att-over-price",
                "channel": "flow_video",
                "modelId": "omni-flash-1.2",
                "prompt": "山谷云海",
                "parameters": q["parameters"],
                "outputCount": 2,
                "quoteId": q["quoteId"],
                "maxCredits": 30,
                "unit": contract.VIDEO_CREDIT_UNIT,
            },
        )
        self.assertEqual(status, 422)
        err = json.loads(raw)
        self.assertEqual(err["code"], "PRICE_EXCEEDED")
        self.assertIs(err["notSubmitted"], True)
        self.assertEqual(len(self.driver.submit_calls), 0)

        # 报价过期后提交 -> QUOTE_EXPIRED + notSubmitted=true
        self.now = "2026-12-03T14:20:00Z"
        status, _, raw = uds_request(
            self.socket_path,
            "POST",
            "/tasks",
            {
                "attemptId": "att-expired-q",
                "channel": "flow_video",
                "modelId": "omni-flash-1.2",
                "prompt": "山谷云海",
                "parameters": q["parameters"],
                "outputCount": 2,
                "quoteId": q["quoteId"],
                "maxCredits": 40,
                "unit": contract.VIDEO_CREDIT_UNIT,
            },
        )
        self.assertEqual(status, 422)
        self.assertEqual(json.loads(raw)["code"], "QUOTE_EXPIRED")
        self.assertEqual(len(self.driver.submit_calls), 0)

    def test_video_and_music_end_to_end_with_verified_media_streaming_and_reference_image(self) -> None:
        # 1. 视频核价 + 带首帧参考图提交 + 全量 SHA-256 媒体流下载
        status, _, qv_raw = uds_request(
            self.socket_path,
            "POST",
            "/quote",
            {
                "channel": "flow_video",
                "modelId": "omni-flash-1.2",
                "prompt": "城市夜景光轨",
                "parameters": {
                    "durationSeconds": 8, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "native",
                    "imageInputs": [{"role": "first_frame", "sha256": sha256_file(self.png_file)}],
                },
                "outputCount": 1,
            },
        )
        self.assertEqual(status, 200)
        qv = json.loads(qv_raw)

        png_b64 = base64.b64encode(self.png_file.read_bytes()).decode("ascii")
        status, _, tv_raw = uds_request(
            self.socket_path,
            "POST",
            "/tasks",
            {
                "attemptId": "att-video-1",
                "channel": "flow_video",
                "modelId": "omni-flash-1.2",
                "prompt": "城市夜景光轨",
                "parameters": qv["parameters"],
                "outputCount": 1,
                "quoteId": qv["quoteId"],
                "maxCredits": qv["credits"],
                "unit": contract.VIDEO_CREDIT_UNIT,
                "images": [{"role": "first_frame", "mimeType": "image/png", "dataBase64": png_b64}],
            },
        )
        self.assertEqual(status, 200)
        tv = json.loads(tv_raw)
        self.assertEqual(tv["state"], "succeeded")
        self.assertEqual(tv["unit"], contract.VIDEO_CREDIT_UNIT)
        self.assertNotIn("creditsSpent", tv)
        self.assertEqual(tv["observedBalanceDelta"], -20)
        self.assertEqual(tv["mediaSha256"], sha256_file(self.video_file))
        # 验证参考图已经落地并传给驱动
        self.assertEqual(len(self.driver.submit_calls[0].image_paths), 1)
        self.assertEqual(self.driver.submit_calls[0].image_paths[0][0], "first_frame")
        self.assertTrue(self.driver.submit_calls[0].image_paths[0][1].is_file())

        m_status, m_headers, m_bytes = uds_request(self.socket_path, "GET", "/tasks/att-video-1/media")
        self.assertEqual(m_status, 200)
        self.assertEqual(m_headers["content-type"], "video/mp4")
        self.assertEqual(m_headers["x-media-sha256"], sha256_file(self.video_file))
        self.assertEqual(sha256_bytes(m_bytes), sha256_file(self.video_file))

        # 2. 音乐核价 + WAV 提交 + 独立 flow_music_credits 与 audio/wav 媒体流
        status, _, qm_raw = uds_request(
            self.socket_path,
            "POST",
            "/quote",
            {
                "channel": "flow_music",
                "modelId": "flow-lyria",
                "prompt": "氛围合成器纯音乐",
                "parameters": {"format": "wav", "instrumental": True, "durationSeconds": 30},
                "outputCount": 1,
            },
        )
        self.assertEqual(status, 200)
        qm = json.loads(qm_raw)
        self.assertEqual(qm["unit"], contract.MUSIC_CREDIT_UNIT)

        status, _, tm_raw = uds_request(
            self.socket_path,
            "POST",
            "/tasks",
            {
                "attemptId": "att-music-1",
                "channel": "flow_music",
                "modelId": "flow-lyria",
                "prompt": "氛围合成器纯音乐",
                "parameters": qm["parameters"],
                "outputCount": 1,
                "quoteId": qm["quoteId"],
                "maxCredits": qm["credits"],
                "unit": contract.MUSIC_CREDIT_UNIT,
            },
        )
        self.assertEqual(status, 200)
        tm = json.loads(tm_raw)
        self.assertEqual(tm["state"], "succeeded")
        self.assertEqual(tm["unit"], contract.MUSIC_CREDIT_UNIT)
        self.assertEqual(tm["mediaSha256"], sha256_file(self.wav_file))

        m_status, m_headers, m_bytes = uds_request(self.socket_path, "GET", "/tasks/att-music-1/media")
        self.assertEqual(m_status, 200)
        self.assertEqual(m_headers["content-type"], "audio/wav")
        self.assertEqual(m_headers["x-media-sha256"], sha256_file(self.wav_file))
        self.assertEqual(sha256_bytes(m_bytes), sha256_file(self.wav_file))

    def test_pre_click_persistence_crash_recovery_idempotency_and_opaque_task_id(self) -> None:
        _, _, q_raw = uds_request(
            self.socket_path,
            "POST",
            "/quote",
            {
                "channel": "flow_video",
                "modelId": "omni-flash-1.2",
                "prompt": "海浪慢推",
                "parameters": {"durationSeconds": 8, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "native"},
                "outputCount": 1,
            },
        )
        q = json.loads(q_raw)

        # 验证驱动调用 submit 时，TaskLedger 已经提前落账 `submitting`！
        seen_status_before_click: list[str] = []

        def crash_mid_click(req: api.UiSubmitRequest) -> api.UiTaskResult:
            row = self.ledger.get(req.attempt_id)
            assert row is not None
            seen_status_before_click.append(row["status"])
            raise RuntimeError("browser crashed after click https://signed.url/?token=SECRET")

        self.driver.submit_handler = crash_mid_click
        task_payload = {
            "attemptId": "att-crash-1",
            "channel": "flow_video",
            "modelId": "omni-flash-1.2",
            "prompt": "海浪慢推",
            "parameters": q["parameters"],
            "outputCount": 1,
            "quoteId": q["quoteId"],
            "maxCredits": q["credits"],
            "unit": contract.VIDEO_CREDIT_UNIT,
        }
        status, _, raw = uds_request(self.socket_path, "POST", "/tasks", task_payload)
        self.assertEqual(seen_status_before_click, ["submitting"])
        self.assertEqual(status, 202)
        res = json.loads(raw)
        self.assertEqual(res["state"], "unknown")
        self.assertIs(res["notSubmitted"], False)
        self.assertNotIn(b"SECRET", raw)
        self.assertEqual(len(self.driver.submit_calls), 1)

        # 模拟重启：新建指向同一 tasks.db 的 FlowBrowserApiService，再次重复 POST 同一 attemptId -> 绝不再调用 driver.submit()！
        restarted_driver = FakeUiDriver(self.video_file, self.wav_file)

        def query_with_bad_task_id(req: api.UiQueryRequest) -> api.UiTaskResult:
            dest = req.output_dir / "rec.mp4"
            shutil.copy2(self.video_file, dest)
            return api.UiTaskResult(
                state="succeeded",
                task_id="https://evil.example/?cookie=BAD",  # 非不透明 URL ID 必须被剥离
                credits_spent=20,
                media_path=dest,
            )

        restarted_driver.query_handler = query_with_bad_task_id
        restarted_service = api.FlowBrowserApiService(
            ledger=TaskLedger(self.state_dir / "tasks.db"),
            driver=restarted_driver,
            media_root=self.media_root,
            clock=lambda: self.now,
        )
        replay_status, replay_body = restarted_service.handle_create_task(task_payload)
        self.assertEqual(replay_status, 200)
        self.assertEqual(replay_body["state"], "succeeded")
        self.assertNotIn("creditsSpent", replay_body)
        self.assertNotIn("creditsSpent", self.ledger.get("att-crash-1")["external_meta"])
        self.assertNotIn("taskId", replay_body)  # 非法 URL 标识被丢弃
        self.assertEqual(len(restarted_driver.submit_calls), 0, "重复 POST 绝不允许再次点击生成")
        self.assertEqual(len(restarted_driver.query_calls), 1)

        # 终态后再 GET 不重复惊动浏览器
        get_status, get_body = restarted_service.handle_get_task("att-crash-1")
        self.assertEqual(get_status, 200)
        self.assertEqual(get_body, replay_body)
        self.assertEqual(len(restarted_driver.query_calls), 1)

    def test_query_passes_private_prompt_and_preserves_missing_history(self) -> None:
        self.driver.query_handler = lambda req: api.UiTaskResult(state="unknown")
        prompt = "海浪慢推\n保留第二行及标点。"
        for attempt_id, evidence in (("current", {"prompt": prompt}), ("legacy", {})):
            with self.subTest(attempt_id=attempt_id):
                self.ledger.create_or_get(
                    task_id=attempt_id,
                    kind="flow_video",
                    idempotency_key=f"flow-attempt:{attempt_id}",
                    request={"modelId": "omni-flash-1.2", "parameters": {}, **evidence},
                    external_meta={
                        "unit": contract.VIDEO_CREDIT_UNIT,
                        "projectUrl": "https://example.test/private-project",
                        "assetUrl": "https://example.test/private-asset",
                    },
                )
                self.ledger.update(attempt_id, status="unknown")
                status, _, raw = uds_request(self.socket_path, "GET", f"/tasks/{attempt_id}")
                self.assertEqual(status, 200)
                self.assertEqual(self.driver.query_calls[-1].prompt, evidence.get("prompt"))
                self.assertEqual(json.loads(raw), {
                    "attemptId": attempt_id, "channel": "flow_video",
                    "state": "unknown", "unit": contract.VIDEO_CREDIT_UNIT,
                })
        self.assertEqual(self.driver.submit_calls, [])

    def test_single_account_serialization_across_video_and_music(self) -> None:
        def slow_quote(req: api.UiQuoteRequest) -> api.UiQuoteResult:
            time.sleep(0.08)
            is_video = req.channel == "flow_video"
            return api.UiQuoteResult(
                channel=req.channel,
                credits=20 if is_video else 10,
                unit=contract.VIDEO_CREDIT_UNIT if is_video else contract.MUSIC_CREDIT_UNIT,
                output_count=1,
                parameters={**req.parameters, "outputCount": 1},
            )

        self.driver.quote_handler = slow_quote
        results: list[int] = []
        errors: list[BaseException] = []

        def run_call(body: dict[str, Any]) -> None:
            try:
                status, _, _ = uds_request(self.socket_path, "POST", "/quote", body)
                results.append(status)
            except BaseException as exc:  # pragma: no cover
                errors.append(exc)

        t1 = threading.Thread(
            target=run_call,
            args=({
                "channel": "flow_video", "modelId": "omni-flash-1.2", "prompt": "镜头 1",
                "parameters": {"durationSeconds": 8, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "native"},
                "outputCount": 1,
            },),
        )
        t2 = threading.Thread(
            target=run_call,
            args=({
                "channel": "flow_music", "modelId": "flow-lyria", "prompt": "配乐 1",
                "parameters": {"format": "wav", "instrumental": True},
                "outputCount": 1,
            },),
        )
        t1.start()
        t2.start()
        t1.join(timeout=10.0)
        t2.join(timeout=10.0)
        self.assertEqual(errors, [])
        self.assertEqual(results, [200, 200])
        self.assertEqual(self.driver.max_concurrent_driver_ops, 1, "双渠道同账号必须严格串行")

    def test_safe_cancel_and_media_tamper_rejection(self) -> None:
        _, _, q_raw = uds_request(
            self.socket_path,
            "POST",
            "/quote",
            {
                "channel": "flow_music", "modelId": "flow-lyria", "prompt": "轻音乐",
                "parameters": {"format": "wav", "instrumental": True},
                "outputCount": 1,
            },
        )
        q = json.loads(q_raw)

        self.driver.submit_handler = lambda req: api.UiTaskResult(
            state="submitted", task_id="ui-cancel-1", credits_quoted=10, not_submitted=False
        )
        status, _, _ = uds_request(
            self.socket_path,
            "POST",
            "/tasks",
            {
                "attemptId": "att-cancel-1",
                "channel": "flow_music",
                "modelId": "flow-lyria",
                "prompt": "轻音乐",
                "parameters": q["parameters"],
                "outputCount": 1,
                "quoteId": q["quoteId"],
                "maxCredits": q["credits"],
                "unit": contract.MUSIC_CREDIT_UNIT,
            },
        )
        self.assertEqual(status, 202)
        c_status, _, c_raw = uds_request(self.socket_path, "POST", "/tasks/att-cancel-1/cancel", {})
        self.assertEqual(c_status, 200)
        c_body = json.loads(c_raw)
        self.assertEqual(c_body["state"], "cancelled")
        self.assertIs(c_body["notSubmitted"], False)
        self.assertEqual(c_body["code"], "CANCEL_UNSAFE")
        self.assertEqual(len(self.driver.submit_calls), 1)
        self.assertEqual(len(self.driver.cancel_calls), 1)

        # 驱动返回媒体路径越权（逃逸 media_root）-> 拒绝入库，标 failed + MEDIA_UNAVAILABLE
        _, _, q2_raw = uds_request(
            self.socket_path,
            "POST",
            "/quote",
            {
                "channel": "flow_music", "modelId": "flow-lyria", "prompt": "越权测试",
                "parameters": {"format": "wav", "instrumental": True},
                "outputCount": 1,
            },
        )
        q2 = json.loads(q2_raw)
        self.driver.submit_handler = lambda _req: api.UiTaskResult(
            state="succeeded", task_id="ui-escape-1", media_path=self.wav_file  # 在 fixtures 目录而非 attempt 目录！
        )
        status, _, raw = uds_request(
            self.socket_path,
            "POST",
            "/tasks",
            {
                "attemptId": "att-escape-1",
                "channel": "flow_music",
                "modelId": "flow-lyria",
                "prompt": "越权测试",
                "parameters": q2["parameters"],
                "outputCount": 1,
                "quoteId": q2["quoteId"],
                "maxCredits": q2["credits"],
                "unit": contract.MUSIC_CREDIT_UNIT,
            },
        )
        self.assertEqual(status, 200)
        esc = json.loads(raw)
        self.assertEqual(esc["state"], "failed")
        self.assertEqual(esc["code"], "MEDIA_UNAVAILABLE")
        m_status, _, _ = uds_request(self.socket_path, "GET", "/tasks/att-escape-1/media")
        self.assertEqual(m_status, 404)

    def test_on_disk_media_tamper_rejected(self) -> None:
        _, _, q_raw = uds_request(
            self.socket_path,
            "POST",
            "/quote",
            {
                "channel": "flow_music", "modelId": "flow-lyria", "prompt": "校验防篡改",
                "parameters": {"format": "wav", "instrumental": True},
                "outputCount": 1,
            },
        )
        q = json.loads(q_raw)
        status, _, _ = uds_request(
            self.socket_path,
            "POST",
            "/tasks",
            {
                "attemptId": "att-tamper-1",
                "channel": "flow_music",
                "modelId": "flow-lyria",
                "prompt": "校验防篡改",
                "parameters": q["parameters"],
                "outputCount": 1,
                "quoteId": q["quoteId"],
                "maxCredits": q["credits"],
                "unit": contract.MUSIC_CREDIT_UNIT,
            },
        )
        self.assertEqual(status, 200)
        # 故意篡改已入库磁盘文件中的 1 个字节 -> GET /media 必须拒发（500 MEDIA_UNAVAILABLE）
        stored_file = self.media_root / "att-tamper-1" / "output.wav"
        data = bytearray(stored_file.read_bytes())
        data[-1] ^= 0xFF
        stored_file.write_bytes(bytes(data))
        m_status, _, m_body = uds_request(self.socket_path, "GET", "/tasks/att-tamper-1/media")
        self.assertEqual(m_status, 500)
        self.assertEqual(json.loads(m_body)["code"], "MEDIA_UNAVAILABLE")

    def test_real_factory_create_driver_end_to_end_over_uds_controlled_page(self) -> None:
        """普通 CI 路径直接调用生产 factory `load_real_ui_driver` -> `scripts.flow_browser_ui.create_driver`，
        在零 Google 网络消耗的受控页面上从 UDS 端到端跑通 video (`omni-flash-1.2` 720p) 与 music (`flow-lyria`)，
        并验证跨模块唯一异常/契约类身份与 Lite 模型冒充拦截。
        """
        import scripts.flow_browser_ui as ui_mod

        # 1. 验证 contract / api / ui 三处导入指向严格同一份类对象（防止 `__main__` 二次加载失配）
        self.assertIs(contract.UiDriverError, api.UiDriverError)
        self.assertIs(contract.UiDriverError, ui_mod.UiDriverError)
        self.assertIs(contract.UiQuoteRequest, api.UiQuoteRequest)
        self.assertIs(contract.UiQuoteRequest, ui_mod.UiQuoteRequest)

        # 验证子进程以脚本路径直接运行入口时，异常类身份依然严格一致
        sub_check = subprocess.run(
            [
                sys.executable,
                "-c",
                (
                    "import runpy, scripts.flow_browser_contract as c, scripts.flow_browser_ui as u; "
                    "ns = runpy.run_path('scripts/flow_browser_api.py', run_name='flow_browser_api_entry_test'); "
                    "assert ns['UiDriverError'] is c.UiDriverError is u.UiDriverError; "
                    "assert ns['UiTaskResult'] is c.UiTaskResult is u.UiTaskResult"
                ),
            ],
            cwd=str(REPO_ROOT),
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(sub_check.returncode, 0, msg=sub_check.stderr)

        # 2. 通过真实生产工厂创建真实 OfficialFlowUiDriver，并核对固定官方入口 URL（无环境覆写）
        real_state = self.tmp / "real_factory_state"
        real_media = real_state / "media"
        real_downloads = self.tmp / "controlled_downloads"
        real_downloads.mkdir(parents=True, exist_ok=True)
        real_socket = self.tmp / "real-flow.sock"

        real_driver = api.load_real_ui_driver(state_dir=real_state, media_root=real_media, profile="cloud-1")
        self.assertIsInstance(real_driver, ui_mod.OfficialFlowUiDriver)
        self.assertEqual(real_driver._urls, ui_mod.PRODUCTION_CHANNEL_URLS)  # type: ignore[attr-defined]
        real_driver._browser_downloads_dir = real_downloads  # type: ignore[attr-defined]
        real_driver._download_timeout_s = 10.0  # type: ignore[attr-defined]

        # 3. 仅在 OS/X11/AT-SPI 边界接入零消耗受控页面状态机（不碰真实浏览器或外网）
        page_state: dict[str, Any] = {
            "mode": "video",  # "video" | "music" | "video_lite"
            "video_balance": 1000,
            "music_balance": 600,
            "video_card_status": None,  # None | "generating" | "ready"
            "music_card_status": None,  # None | "ready"
            "generate_clicks": {"video": 0, "music": 0},
            "pasted_prompts": [],
        }

        def build_controlled_snapshot() -> dict[str, Any]:
            mode = page_state["mode"]
            if mode == "video_lite":
                return {
                    "ok": True,
                    "has_document": True,
                    "address_url": ui_mod.PRODUCTION_CHANNEL_URLS["flow_video"],
                    "texts": [
                        "Model: Omni Flash 1.2 Lite",
                        "1 output",
                        "Balance: 1000",
                        "SECRET_PAGE_MARKER_DO_NOT_LEAK",
                    ],
                    "controls": [
                        {"index": 0, "role": "entry", "name": "Prompt", "text": "", "states": ["enabled", "sensitive"]},
                        {"index": 1, "role": "radio button", "name": "Omni Flash 1.2 Lite", "text": "", "states": ["enabled", "selected"]},
                        {"index": 2, "role": "button", "name": "Generate 15 credits", "text": "", "states": ["enabled", "sensitive"]},
                    ],
                    "cards": [],
                    "file_dialogs": [],
                }
            if mode == "video":
                controls: list[dict[str, Any]] = [
                    {"index": 0, "role": "entry", "name": "Prompt", "text": "", "states": ["enabled", "sensitive"]},
                    {"index": 1, "role": "radio button", "name": "Omni Flash 1.2", "text": "", "states": ["enabled", "selected"]},
                    {"index": 2, "role": "radio button", "name": "1 output", "text": "", "states": ["enabled", "selected"]},
                    {"index": 3, "role": "button", "name": "Generate 15 credits", "text": "", "states": ["enabled", "sensitive"]},
                ]
                cards: list[dict[str, Any]] = []
                if page_state["video_card_status"] == "generating":
                    cards.append({"card_id": "card:omni-001", "texts": ["Generating..."], "control_indices": []})
                elif page_state["video_card_status"] == "ready":
                    controls.append(
                        {"index": 4, "role": "button", "name": "Download original MP4", "text": "", "states": ["enabled", "sensitive"]}
                    )
                    cards.append({"card_id": "card:omni-001", "texts": ["Ready"], "control_indices": [4]})
                return {
                    "ok": True,
                    "has_document": True,
                    "address_url": ui_mod.PRODUCTION_CHANNEL_URLS["flow_video"],
                    "texts": ["Model: Omni Flash 1.2", "1 output", "8s", f"Balance: {page_state['video_balance']}"],
                    "controls": controls,
                    "cards": cards,
                    "file_dialogs": [],
                }
            # music
            controls = [
                {"index": 0, "role": "entry", "name": "Prompt music", "text": "", "states": ["enabled", "sensitive"]},
                {"index": 1, "role": "radio button", "name": "Lyria 3 Pro", "text": "", "states": ["enabled", "selected"]},
                {"index": 2, "role": "radio button", "name": "1 output", "text": "", "states": ["enabled", "selected"]},
                {"index": 3, "role": "button", "name": "Generate 10 credits", "text": "", "states": ["enabled", "sensitive"]},
            ]
            cards = []
            if page_state["music_card_status"] == "ready":
                controls.append(
                    {"index": 4, "role": "button", "name": "Download original WAV", "text": "", "states": ["enabled", "sensitive"]}
                )
                cards.append({"card_id": "card:lyria-001", "texts": ["Ready"], "control_indices": [4]})
            return {
                "ok": True,
                "has_document": True,
                "address_url": ui_mod.PRODUCTION_CHANNEL_URLS["flow_music"],
                "texts": ["Model: Lyria 3 Pro", "1 output", f"Balance: {page_state['music_balance']}"],
                "controls": controls,
                "cards": cards,
                "file_dialogs": [],
            }

        def fake_run_atspi(*args: str, not_submitted: bool) -> dict[str, Any]:
            _ = not_submitted
            if args[0] == "snapshot":
                return build_controlled_snapshot()
            if args[0] == "download_receipt":
                mode = page_state["mode"]
                cid, ext = ("omni-001", "mp4") if mode == "video" else ("lyria-001", "wav")
                self.assertEqual(args[1:], (
                    f"card:{cid}", ui_mod.PRODUCTION_CHANNEL_URLS[f"flow_{mode}"], "4",
                    "button", f"Download original {ext.upper()}", ext,
                ))
                shutil.copy2(self.video_file if mode == "video" else self.wav_file, real_downloads / f"receipt.{ext}")
                return {"ok": True, "do_action": True}
            if args[0] == "act":
                idx = int(args[1])
                action = args[2]
                if action == "focus":
                    return {"ok": True, "focused": True}
                if action == "click":
                    if page_state["mode"] == "video" and idx == 3:
                        page_state["generate_clicks"]["video"] += 1
                        page_state["video_balance"] -= 15
                        page_state["video_card_status"] = "generating"
                        return {"ok": True, "do_action": True}
                    if page_state["mode"] == "music" and idx == 3:
                        page_state["generate_clicks"]["music"] += 1
                        page_state["music_balance"] -= 10
                        page_state["music_card_status"] = "ready"
                        return {"ok": True, "do_action": True}
                    return {"ok": True, "do_action": True}
            raise AssertionError(f"Unexpected AT-SPI call: {args!r}")

        real_driver._ensure_browser_alive = lambda *, not_submitted: None  # type: ignore[method-assign]
        real_driver._run_atspi = fake_run_atspi  # type: ignore[method-assign]
        real_driver._paste_text = lambda text, *, not_submitted=True: page_state["pasted_prompts"].append(text)  # type: ignore[method-assign]

        real_service = api.FlowBrowserApiService(
            ledger=TaskLedger(real_state / "tasks.db"),
            driver=real_driver,
            media_root=real_media,
            clock=lambda: self.now,
        )
        real_server = api.FlowBrowserUdsServer(
            socket_path=real_socket,
            service=real_service,
            socket_mode=0o600,
        )
        real_server.start_background()
        try:
            # 3a. 受控页面误选 Omni Flash 1.2 Lite -> 真实驱动抛 CAPABILITY_UNAVAILABLE 且零页面原文泄漏
            page_state["mode"] = "video_lite"
            st, _, raw = uds_request(
                real_socket,
                "POST",
                "/quote",
                {
                    "channel": "flow_video",
                    "modelId": "omni-flash-1.2",
                    "prompt": "清晨薄雾湖面",
                    "parameters": {"durationSeconds": 8, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "native"},
                    "outputCount": 1,
                },
            )
            self.assertEqual(st, 422)
            lite_err = json.loads(raw)
            self.assertEqual(lite_err["code"], "CAPABILITY_UNAVAILABLE")
            self.assertIs(lite_err["notSubmitted"], True)
            self.assertNotIn(b"SECRET_PAGE_MARKER_DO_NOT_LEAK", raw)

            # 3b. 视频通道端到端：POST /quote -> POST /tasks (submitted) -> 重复 POST (不二点) -> GET /tasks -> GET /media
            page_state["mode"] = "video"
            st, _, qv_raw = uds_request(
                real_socket,
                "POST",
                "/quote",
                {
                    "channel": "flow_video",
                    "modelId": "omni-flash-1.2",
                    "prompt": "清晨薄雾湖面",
                    "parameters": {"durationSeconds": 8, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "native"},
                    "outputCount": 1,
                },
            )
            self.assertEqual(st, 200, msg=qv_raw.decode("utf-8", errors="replace"))
            qv = json.loads(qv_raw)
            self.assertEqual(qv["credits"], 15)
            self.assertEqual(qv["outputCount"], 1)
            self.assertEqual(qv["unit"], contract.VIDEO_CREDIT_UNIT)

            video_submit_payload = {
                "attemptId": "att-real-video-1",
                "channel": "flow_video",
                "modelId": "omni-flash-1.2",
                "prompt": "清晨薄雾湖面",
                "parameters": qv["parameters"],
                "outputCount": 1,
                "quoteId": qv["quoteId"],
                "maxCredits": 15,
                "unit": contract.VIDEO_CREDIT_UNIT,
            }
            st, _, tv_raw = uds_request(real_socket, "POST", "/tasks", video_submit_payload)
            self.assertEqual(st, 202, msg=tv_raw.decode("utf-8", errors="replace"))
            tv = json.loads(tv_raw)
            self.assertEqual(tv["state"], "submitted")
            self.assertEqual(tv["taskId"], "card:omni-001")
            self.assertEqual(page_state["generate_clicks"]["video"], 1)

            # 重复 POST 同一 attemptId：必须转只读 query，绝不再点 Generate！
            st, _, replay_raw = uds_request(real_socket, "POST", "/tasks", video_submit_payload)
            self.assertEqual(st, 200)
            self.assertEqual(json.loads(replay_raw)["state"], "submitted")
            self.assertEqual(page_state["generate_clicks"]["video"], 1)

            # 受控页面完成后，GET /tasks/{attemptId} 触发绑定卡片下载并全量校验落库
            page_state["video_card_status"] = "ready"
            st, _, done_raw = uds_request(real_socket, "GET", "/tasks/att-real-video-1")
            self.assertEqual(st, 200, msg=done_raw.decode("utf-8", errors="replace"))
            done = json.loads(done_raw)
            self.assertEqual(done["state"], "succeeded")
            self.assertEqual(done["taskId"], "card:omni-001")
            self.assertEqual(done["creditsQuoted"], 15)
            self.assertNotIn("creditsSpent", done)
            self.assertEqual(done["observedBalanceDelta"], -15)
            self.assertEqual(done["mediaSha256"], sha256_file(self.video_file))

            m_st, m_hdrs, m_bytes = uds_request(real_socket, "GET", "/tasks/att-real-video-1/media")
            self.assertEqual(m_st, 200)
            self.assertEqual(m_hdrs["content-type"], "video/mp4")
            self.assertEqual(m_hdrs["x-media-sha256"], sha256_file(self.video_file))
            self.assertEqual(sha256_bytes(m_bytes), sha256_file(self.video_file))

            # 3c. 音乐通道端到端：POST /quote -> POST /tasks -> GET /media (独立 flow_music_credits)
            page_state["mode"] = "music"
            st, _, qm_raw = uds_request(
                real_socket,
                "POST",
                "/quote",
                {
                    "channel": "flow_music",
                    "modelId": "flow-lyria",
                    "prompt": "宁静木吉他纯音乐",
                    "parameters": {"format": "wav", "instrumental": True, "durationSeconds": 30},
                    "outputCount": 1,
                },
            )
            self.assertEqual(st, 200, msg=qm_raw.decode("utf-8", errors="replace"))
            qm = json.loads(qm_raw)
            self.assertEqual(qm["credits"], 10)
            self.assertEqual(qm["unit"], contract.MUSIC_CREDIT_UNIT)

            st, _, tm_raw = uds_request(
                real_socket,
                "POST",
                "/tasks",
                {
                    "attemptId": "att-real-music-1",
                    "channel": "flow_music",
                    "modelId": "flow-lyria",
                    "prompt": "宁静木吉他纯音乐",
                    "parameters": qm["parameters"],
                    "outputCount": 1,
                    "quoteId": qm["quoteId"],
                    "maxCredits": 10,
                    "unit": contract.MUSIC_CREDIT_UNIT,
                },
            )
            self.assertEqual(st, 200, msg=tm_raw.decode("utf-8", errors="replace"))
            tm = json.loads(tm_raw)
            self.assertEqual(tm["state"], "succeeded")
            self.assertEqual(tm["taskId"], "card:lyria-001")
            self.assertEqual(tm["unit"], contract.MUSIC_CREDIT_UNIT)
            self.assertEqual(tm["creditsQuoted"], 10)
            self.assertNotIn("creditsSpent", tm)
            self.assertEqual(tm["observedBalanceDelta"], -10)
            self.assertEqual(tm["mediaSha256"], sha256_file(self.wav_file))

            mm_st, mm_hdrs, mm_bytes = uds_request(real_socket, "GET", "/tasks/att-real-music-1/media")
            self.assertEqual(mm_st, 200)
            self.assertEqual(mm_hdrs["content-type"], "audio/wav")
            self.assertEqual(mm_hdrs["x-media-sha256"], sha256_file(self.wav_file))
            self.assertEqual(sha256_bytes(mm_bytes), sha256_file(self.wav_file))
            self.assertEqual(page_state["generate_clicks"], {"video": 1, "music": 1})
        finally:
            real_server.close()

    def test_pre_submit_input_cleanup_hardlink_ingest_expired_quotes_and_retention(self) -> None:
        import contextlib
        import io

        # 1) SQLite PRAGMA 检查：WAL + synchronous=FULL + foreign_keys=ON + busy_timeout=10000
        conn = self.service._connect()
        try:
            self.assertEqual(conn.execute("PRAGMA journal_mode").fetchone()[0].lower(), "wal")
            self.assertEqual(conn.execute("PRAGMA synchronous").fetchone()[0], 2)
            self.assertEqual(conn.execute("PRAGMA foreign_keys").fetchone()[0], 1)
            self.assertEqual(conn.execute("PRAGMA busy_timeout").fetchone()[0], 10000)
        finally:
            conn.close()

        # 2) 过期未消费报价在下次 quote 写入时自动清扫
        _, _, q_old_raw = uds_request(
            self.socket_path,
            "POST",
            "/quote",
            {
                "channel": "flow_video",
                "modelId": "omni-flash-1.2",
                "prompt": "过期报价清扫测试",
                "parameters": {"durationSeconds": 8, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "native"},
                "outputCount": 1,
            },
        )
        q_old = json.loads(q_old_raw)
        self.now = "2026-12-03T19:00:00Z"  # 超过 q_old 的 expires_at (18:00:00Z)
        _, _, q_new_raw = uds_request(
            self.socket_path,
            "POST",
            "/quote",
            {
                "channel": "flow_video",
                "modelId": "omni-flash-1.2",
                "prompt": "新报价触发清理",
                "parameters": {"durationSeconds": 8, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "native"},
                "outputCount": 1,
            },
        )
        q_new = json.loads(q_new_raw)
        conn = self.service._connect()
        try:
            old_row = conn.execute("SELECT quote_id FROM flow_quotes WHERE quote_id = ?", (q_old["quoteId"],)).fetchone()
            new_row = conn.execute("SELECT quote_id FROM flow_quotes WHERE quote_id = ?", (q_new["quoteId"],)).fetchone()
        finally:
            conn.close()
        self.assertIsNone(old_row)
        self.assertIsNotNone(new_row)

        # 3) 预提交失败（非法图片与驱动 not_submitted=True 拒绝）必须清理 attempt_dir/inputs
        self.now = "2026-12-03T14:00:00Z"
        bad_bytes = b"not-a-valid-png-file-at-all-0123456789"
        _, _, q_bad_img_raw = uds_request(
            self.socket_path,
            "POST",
            "/quote",
            {
                "channel": "flow_video",
                "modelId": "omni-flash-1.2",
                "prompt": "坏图清理",
                "parameters": {
                    "durationSeconds": 8, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "native",
                    "imageInputs": [{"role": "first_frame", "sha256": sha256_bytes(bad_bytes)}],
                },
                "outputCount": 1,
            },
        )
        q_bad_img = json.loads(q_bad_img_raw)
        bad_b64 = base64.b64encode(bad_bytes).decode("ascii")
        st_bad, _, _ = uds_request(
            self.socket_path,
            "POST",
            "/tasks",
            {
                "attemptId": "att-bad-img-clean",
                "channel": "flow_video",
                "modelId": "omni-flash-1.2",
                "prompt": "坏图清理",
                "parameters": q_bad_img["parameters"],
                "outputCount": 1,
                "quoteId": q_bad_img["quoteId"],
                "maxCredits": 20,
                "unit": contract.VIDEO_CREDIT_UNIT,
                "images": [{"role": "first_frame", "mimeType": "image/png", "dataBase64": bad_b64}],
            },
        )
        self.assertEqual(st_bad, 400)
        self.assertFalse((self.media_root / "att-bad-img-clean" / "inputs").exists())

        _, _, q_pre_img_raw = uds_request(
            self.socket_path,
            "POST",
            "/quote",
            {
                "channel": "flow_video",
                "modelId": "omni-flash-1.2",
                "prompt": "坏图清理",
                "parameters": {
                    "durationSeconds": 8, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "native",
                    "imageInputs": [{"role": "first_frame", "sha256": sha256_file(self.png_file)}],
                },
                "outputCount": 1,
            },
        )
        q_pre_img = json.loads(q_pre_img_raw)
        png_b64 = base64.b64encode(self.png_file.read_bytes()).decode("ascii")
        self.driver.submit_handler = lambda _req: (_ for _ in ()).throw(
            api.UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
        )
        st_pre, _, _ = uds_request(
            self.socket_path,
            "POST",
            "/tasks",
            {
                "attemptId": "att-presubmit-clean",
                "channel": "flow_video",
                "modelId": "omni-flash-1.2",
                "prompt": "坏图清理",
                "parameters": q_pre_img["parameters"],
                "outputCount": 1,
                "quoteId": q_pre_img["quoteId"],
                "maxCredits": 20,
                "unit": contract.VIDEO_CREDIT_UNIT,
                "images": [{"role": "first_frame", "mimeType": "image/png", "dataBase64": png_b64}],
            },
        )
        self.assertEqual(st_pre, 422)
        self.assertFalse((self.media_root / "att-presubmit-clean" / "inputs").exists())
        self.driver.submit_handler = None

        # 4) 同卷 _ingest_verified_media 优先硬链接（共享 inode，零双份副本）
        _, _, q_hl_raw = uds_request(
            self.socket_path,
            "POST",
            "/quote",
            {
                "channel": "flow_video",
                "modelId": "omni-flash-1.2",
                "prompt": "硬链接入库测试",
                "parameters": {"durationSeconds": 8, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "native"},
                "outputCount": 1,
            },
        )
        q_hl = json.loads(q_hl_raw)
        st_hl, _, _ = uds_request(
            self.socket_path,
            "POST",
            "/tasks",
            {
                "attemptId": "att-hardlink-1",
                "channel": "flow_video",
                "modelId": "omni-flash-1.2",
                "prompt": "硬链接入库测试",
                "parameters": q_hl["parameters"],
                "outputCount": 1,
                "quoteId": q_hl["quoteId"],
                "maxCredits": 20,
                "unit": contract.VIDEO_CREDIT_UNIT,
            },
        )
        self.assertEqual(st_hl, 200)
        raw_mp4 = self.media_root / "att-hardlink-1" / "raw" / "raw.mp4"
        out_mp4 = self.media_root / "att-hardlink-1" / "output.mp4"
        self.assertEqual(raw_mp4.stat().st_ino, out_mp4.stat().st_ino)

        # 5) 7 天过期媒体/尝试清扫：清理超期终态文件，保留未超期、非终态及全部 tasks.db 账本行
        attempts_dir = self.state_dir / "ui_attempts"
        attempts_dir.mkdir(parents=True, exist_ok=True)
        for aid, status, updated_at in (
            ("att-expired-term", "succeeded", "2026-11-20T00:00:00Z"),
            ("att-expired-unknown", "unknown", "2026-11-20T00:00:00Z"),
            ("att-recent-term", "failed", "2026-12-01T00:00:00Z"),
        ):
            self.ledger.create_or_get(
                task_id=aid,
                kind="flow_video",
                idempotency_key=f"flow-attempt:{aid}",
                request={"parameters": {}},
                external_meta={"unit": contract.VIDEO_CREDIT_UNIT},
            )
            self.ledger.update(aid, status=status)
            conn = self.service._connect()
            try:
                conn.execute("UPDATE external_tasks SET updated_at = ? WHERE task_id = ?", (updated_at, aid))
            finally:
                conn.close()
            mdir = self.media_root / aid
            mdir.mkdir(parents=True, exist_ok=True)
            (mdir / "output.mp4").write_bytes(b"placeholder")
            digest = sha256_bytes(aid.encode("utf-8"))[:28]
            (attempts_dir / f"{digest}.json").write_text("{}", encoding="utf-8")

        cleaned = self.service.cleanup_expired_artifacts(retention_days=7)
        self.assertEqual(cleaned, {"removed_media_dirs": 1, "removed_attempt_files": 1})
        self.assertFalse((self.media_root / "att-expired-term").exists())
        self.assertFalse((attempts_dir / f"{sha256_bytes(b'att-expired-term')[:28]}.json").exists())
        self.assertTrue((self.media_root / "att-expired-unknown").is_dir())
        self.assertTrue((self.media_root / "att-recent-term").is_dir())
        self.assertIsNotNone(self.ledger.get("att-expired-term"))

        # 6) except Exception 边界向 stderr 输出脱敏异常类型与简短 trace，严禁泄露签名 URL/token/prompt；handler timeout=30
        self.assertEqual(api._FlowUdsRequestHandler.timeout, 30)
        self.driver.quote_handler = lambda _req: (_ for _ in ()).throw(
            RuntimeError("https://storage.googleapis.com/secret?X-Goog-Signature=LEAK_999 prompt=TOPSECRET")
        )
        stderr_buf = io.StringIO()
        with contextlib.redirect_stderr(stderr_buf):
            st_err, _, _ = uds_request(
                self.socket_path,
                "POST",
                "/quote",
                {
                    "channel": "flow_video",
                    "modelId": "omni-flash-1.2",
                    "prompt": "异常脱敏日志",
                    "parameters": {"durationSeconds": 8, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "native"},
                    "outputCount": 1,
                },
            )
        self.assertEqual(st_err, 503)
        logged = stderr_buf.getvalue()
        self.assertIn("context=handle_quote", logged)
        self.assertIn("exc=RuntimeError", logged)
        self.assertNotIn("LEAK_999", logged)
        self.assertNotIn("TOPSECRET", logged)
        self.assertNotIn("storage.googleapis.com", logged)

    def test_media_inputs_image_and_binary_source_video_protocol_and_cleanup(self) -> None:
        """Verify UDS imageInputs (1-3 refs / first+last) and binary octet-stream source video edit/extend + cleanup."""
        self.driver.quote_handler = None
        self.driver.submit_handler = None
        self.driver.query_handler = None

        png_a = self.png_file
        png_b = make_test_png(self.tmp / "sample_b.png")
        png_c = self.tmp / "sample_c.png"
        if shutil.which("ffmpeg"):
            subprocess.run(
                [
                    shutil.which("ffmpeg"), "-y", "-hide_banner", "-loglevel", "error",
                    "-f", "lavfi", "-i", "color=c=crimson:s=64x64:d=1",
                    "-frames:v", "1", str(png_c),
                ],
                check=True,
            )
        else:
            png_c.write_bytes(b"\x89PNG\r\n\x1a\n" + b"\x02" * 48)
        sha_a, sha_b, sha_c = sha256_file(png_a), sha256_file(png_b), sha256_file(png_c)
        b64_a = base64.b64encode(png_a.read_bytes()).decode("ascii")
        b64_b = base64.b64encode(png_b.read_bytes()).decode("ascii")
        b64_c = base64.b64encode(png_c.read_bytes()).decode("ascii")

        base_vid = {"durationSeconds": 8, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "native"}

        # 1) 纯文本与音乐保持原参数集（绝不注入 imageInputs / videoMode / sourceVideoSha256）
        st_txt, _, raw_txt = uds_request(
            self.socket_path,
            "POST",
            "/quote",
            {
                "channel": "flow_video",
                "modelId": "omni-flash-1.2",
                "prompt": "纯文本保持原样",
                "parameters": dict(base_vid),
                "outputCount": 1,
            },
        )
        self.assertEqual(st_txt, 200)
        q_txt = json.loads(raw_txt)
        for forbidden_key in ("imageInputs", "videoMode", "sourceVideoSha256"):
            self.assertNotIn(forbidden_key, q_txt["parameters"])

        # 2) 1-3 张 reference + 首尾帧 JSON 提交，严格按顺序与 SHA-256 绑定 quote -> submit
        for tag, img_inputs, img_payloads in (
            (
                "3refs",
                [
                    {"role": "reference", "sha256": sha_a},
                    {"role": "reference", "sha256": sha_b},
                    {"role": "reference", "sha256": sha_c},
                ],
                [
                    {"role": "reference", "mimeType": "image/png", "dataBase64": b64_a},
                    {"role": "reference", "mimeType": "image/png", "dataBase64": b64_b},
                    {"role": "reference", "mimeType": "image/png", "dataBase64": b64_c},
                ],
            ),
            (
                "first-last",
                [
                    {"role": "first_frame", "sha256": sha_a},
                    {"role": "last_frame", "sha256": sha_c},
                ],
                [
                    {"role": "first_frame", "mimeType": "image/png", "dataBase64": b64_a},
                    {"role": "last_frame", "mimeType": "image/png", "dataBase64": b64_c},
                ],
            ),
        ):
            with self.subTest(image_combo=tag):
                st_q, _, raw_q = uds_request(
                    self.socket_path,
                    "POST",
                    "/quote",
                    {
                        "channel": "flow_video",
                        "modelId": "omni-flash-1.2",
                        "prompt": f"带参考素材 {tag}",
                        "parameters": {**base_vid, "imageInputs": img_inputs},
                        "outputCount": 1,
                    },
                )
                self.assertEqual(st_q, 200)
                q = json.loads(raw_q)
                self.assertEqual(q["parameters"]["imageInputs"], img_inputs)

                st_t, _, raw_t = uds_request(
                    self.socket_path,
                    "POST",
                    "/tasks",
                    {
                        "attemptId": f"att-img-{tag}",
                        "channel": "flow_video",
                        "modelId": "omni-flash-1.2",
                        "prompt": f"带参考素材 {tag}",
                        "parameters": q["parameters"],
                        "outputCount": 1,
                        "quoteId": q["quoteId"],
                        "maxCredits": 20,
                        "unit": contract.VIDEO_CREDIT_UNIT,
                        "images": img_payloads,
                    },
                )
                self.assertEqual(st_t, 200)
                last_call = self.driver.submit_calls[-1]
                self.assertEqual([r for r, _ in last_call.image_paths], [x["role"] for x in img_inputs])
                for idx, (role, p) in enumerate(last_call.image_paths):
                    self.assertTrue(p.is_file())
                    self.assertEqual(sha256_file(p), img_inputs[idx]["sha256"])
                    self.assertRegex(
                        p.name,
                        rf"^{idx:02d}_{role}_{img_inputs[idx]['sha256'][:8]}_[0-9a-f]{{8}}\.(?:png|jpg|webp)$",
                    )

        # 2b) 复用同一参考图发起两次独立任务：保持相同内容摘要/SHA-256 绑定，同时每次落盘文件名带独立随机后缀防媒体库同名冲突
        reused_params = {**base_vid, "imageInputs": [{"role": "reference", "sha256": sha_a}]}
        reused_names: list[str] = []
        reused_digests: list[str] = []
        for run_idx in range(2):
            st_rq, _, raw_rq = uds_request(
                self.socket_path,
                "POST",
                "/quote",
                {
                    "channel": "flow_video",
                    "modelId": "omni-flash-1.2",
                    "prompt": "复用同一参考图生成新镜头",
                    "parameters": reused_params,
                    "outputCount": 1,
                },
            )
            self.assertEqual(st_rq, 200)
            rq = json.loads(raw_rq)
            st_rt, _, raw_rt = uds_request(
                self.socket_path,
                "POST",
                "/tasks",
                {
                    "attemptId": f"att-reuse-ref-{run_idx}",
                    "channel": "flow_video",
                    "modelId": "omni-flash-1.2",
                    "prompt": "复用同一参考图生成新镜头",
                    "parameters": rq["parameters"],
                    "outputCount": 1,
                    "quoteId": rq["quoteId"],
                    "maxCredits": 20,
                    "unit": contract.VIDEO_CREDIT_UNIT,
                    "images": [{"role": "reference", "mimeType": "image/png", "dataBase64": b64_a}],
                },
            )
            self.assertEqual(st_rt, 200)
            reused_call = self.driver.submit_calls[-1]
            self.assertEqual(len(reused_call.image_paths), 1)
            r_role, r_path = reused_call.image_paths[0]
            self.assertEqual(r_role, "reference")
            self.assertEqual(sha256_file(r_path), sha_a)
            self.assertRegex(r_path.name, rf"^00_reference_{sha_a[:8]}_[0-9a-f]{{8}}\.png$")
            reused_names.append(r_path.name)
            row = self.service.ledger.get(f"att-reuse-ref-{run_idx}")
            assert row is not None
            reused_digests.append(row["request"]["inputDigest"])
        self.assertEqual(reused_digests[0], reused_digests[1])
        self.assertNotEqual(reused_names[0], reused_names[1])

        # 3) 图片参数非法矩阵全部在 quote/submit 前拒绝（混用、孤立尾帧、>3张、大写SHA、无imageInputs带images、/quote带images、音乐带imageInputs、SHA不匹配）
        for bad_label, bad_params in (
            ("mix_ref_first", {**base_vid, "imageInputs": [{"role": "reference", "sha256": sha_a}, {"role": "first_frame", "sha256": sha_b}]}),
            ("standalone_last", {**base_vid, "imageInputs": [{"role": "last_frame", "sha256": sha_a}]}),
            ("four_refs", {**base_vid, "imageInputs": [{"role": "reference", "sha256": sha_a}] * 4}),
            ("upper_sha", {**base_vid, "imageInputs": [{"role": "reference", "sha256": sha_a.upper()}]}),
            ("mix_video_and_image", {**base_vid, "imageInputs": [{"role": "first_frame", "sha256": sha_a}], "videoMode": "edit", "sourceVideoSha256": sha_a}),
        ):
            with self.subTest(bad_quote_params=bad_label):
                st_b, _, raw_b = uds_request(
                    self.socket_path,
                    "POST",
                    "/quote",
                    {
                        "channel": "flow_video",
                        "modelId": "omni-flash-1.2",
                        "prompt": "非法组合",
                        "parameters": bad_params,
                        "outputCount": 1,
                    },
                )
                self.assertEqual(st_b, 400)
                self.assertEqual(json.loads(raw_b)["code"], "INVALID_INPUT")

        # /quote 严禁附带媒体字节
        st_qimg, _, _ = uds_request(
            self.socket_path,
            "POST",
            "/quote",
            {
                "channel": "flow_video",
                "modelId": "omni-flash-1.2",
                "prompt": "报价禁传图",
                "parameters": {**base_vid, "imageInputs": [{"role": "first_frame", "sha256": sha_a}]},
                "outputCount": 1,
                "images": [{"role": "first_frame", "mimeType": "image/png", "dataBase64": b64_a}],
            },
        )
        self.assertEqual(st_qimg, 400)

        # flow_music 严禁带 imageInputs
        st_mimg, _, _ = uds_request(
            self.socket_path,
            "POST",
            "/quote",
            {
                "channel": "flow_music",
                "modelId": "flow-lyria",
                "prompt": "音乐禁图",
                "parameters": {"format": "wav", "imageInputs": [{"role": "reference", "sha256": sha_a}]},
                "outputCount": 1,
            },
        )
        self.assertEqual(st_mimg, 400)

        # images SHA 与 imageInputs 不匹配 -> 400
        st_q_ref, _, raw_q_ref = uds_request(
            self.socket_path,
            "POST",
            "/quote",
            {
                "channel": "flow_video",
                "modelId": "omni-flash-1.2",
                "prompt": "摘要核对",
                "parameters": {**base_vid, "imageInputs": [{"role": "reference", "sha256": sha_a}]},
                "outputCount": 1,
            },
        )
        self.assertEqual(st_q_ref, 200)
        q_ref = json.loads(raw_q_ref)
        st_bad_sha, _, _ = uds_request(
            self.socket_path,
            "POST",
            "/tasks",
            {
                "attemptId": "att-bad-img-sha",
                "channel": "flow_video",
                "modelId": "omni-flash-1.2",
                "prompt": "摘要核对",
                "parameters": q_ref["parameters"],
                "outputCount": 1,
                "quoteId": q_ref["quoteId"],
                "maxCredits": 20,
                "unit": contract.VIDEO_CREDIT_UNIT,
                "images": [{"role": "reference", "mimeType": "image/png", "dataBase64": b64_c}],
            },
        )
        self.assertEqual(st_bad_sha, 400)

        # 4) 源视频 binary framing (Content-Type: application/octet-stream + X-Frame-Metadata-Length)：edit & extend 端到端 + 临时文件清扫
        src_mp4 = make_test_mp4(self.tmp / "source_5s.mp4", duration_s=5, color="navy")
        src_bytes = src_mp4.read_bytes()
        src_sha = sha256_bytes(src_bytes)
        observed_during_submit: list[tuple[str, bool, str]] = []

        def inspect_source_submit(req: api.UiSubmitRequest) -> api.UiTaskResult:
            assert req.source_video_path is not None
            exists_now = req.source_video_path.is_file()
            actual_sha = sha256_file(req.source_video_path) if exists_now else ""
            observed_during_submit.append((str(req.parameters.get("videoMode")), exists_now, actual_sha))
            out_file = req.output_dir / f"edited_{req.attempt_id}.mp4"
            shutil.copy2(self.video_file, out_file)
            return api.UiTaskResult(
                state="succeeded",
                task_id=f"ed-{req.attempt_id}",
                credits_quoted=20,
                observed_balance_before=1000,
                observed_balance_after=980,
                media_path=out_file,
                content_type="video/mp4",
                not_submitted=False,
            )

        self.driver.submit_handler = inspect_source_submit
        for vmode in ("edit", "extend"):
            with self.subTest(video_mode=vmode):
                st_qv, _, raw_qv = uds_request(
                    self.socket_path,
                    "POST",
                    "/quote",
                    {
                        "channel": "flow_video",
                        "modelId": "omni-flash-1.2",
                        "prompt": f"将人物外套换为深蓝风衣 {vmode}",
                        "parameters": {
                            "durationSeconds": 5,
                            "aspectRatio": "16:9",
                            "resolution": "720p",
                            "audioMode": "native",
                            "videoMode": vmode,
                            "sourceVideoSha256": src_sha,
                        },
                        "outputCount": 1,
                    },
                )
                self.assertEqual(st_qv, 200)
                qv = json.loads(raw_qv)
                meta_payload = {
                    "attemptId": f"att-src-{vmode}",
                    "channel": "flow_video",
                    "modelId": "omni-flash-1.2",
                    "prompt": f"将人物外套换为深蓝风衣 {vmode}",
                    "parameters": qv["parameters"],
                    "outputCount": 1,
                    "quoteId": qv["quoteId"],
                    "maxCredits": 20,
                    "unit": contract.VIDEO_CREDIT_UNIT,
                }
                st_sv, _, raw_sv = uds_binary_request(
                    self.socket_path, "POST", "/tasks", meta_payload, src_bytes
                )
                self.assertEqual(st_sv, 200)
                sv = json.loads(raw_sv)
                self.assertEqual(sv["state"], "succeeded")
                # submit 返回后源视频 MP4 与 .staging 必须立即删除
                self.assertFalse((self.media_root / f"att-src-{vmode}" / "inputs").exists())
                staging_dir = self.media_root / ".staging"
                if staging_dir.exists():
                    self.assertEqual(list(staging_dir.iterdir()), [])

                # 相同 attemptId + 同参数 binary 重放必须幂等且不二次调用 driver.submit()
                submit_count_before = len(observed_during_submit)
                st_rep, _, raw_rep = uds_binary_request(
                    self.socket_path, "POST", "/tasks", meta_payload, src_bytes
                )
                self.assertEqual(st_rep, 200)
                self.assertEqual(len(observed_during_submit), submit_count_before)
                self.assertEqual(json.loads(raw_rep)["state"], "succeeded")

                # 相同 attemptId + 不同提示词 -> 409 CONFLICT 且清理 .staging
                st_conf, _, raw_conf = uds_binary_request(
                    self.socket_path,
                    "POST",
                    "/tasks",
                    {**meta_payload, "prompt": "冲突提示词"},
                    src_bytes,
                )
                self.assertEqual(st_conf, 409)
                self.assertEqual(json.loads(raw_conf)["code"], "CONFLICT")
                if staging_dir.exists():
                    self.assertEqual(list(staging_dir.iterdir()), [])

        self.assertEqual(
            observed_during_submit,
            [("edit", True, src_sha), ("extend", True, src_sha)],
        )
        self.driver.submit_handler = None

        # 5) 源视频负例矩阵：超时长 (>15.1s)、SHA不匹配、非MP4(WebM)、JSON传videoMode、无videoMode传octet-stream、/quote传octet-stream、禁用字段、超256KiB元数据、quote模式篡改
        st_q_ed, _, raw_q_ed = uds_request(
            self.socket_path,
            "POST",
            "/quote",
            {
                "channel": "flow_video",
                "modelId": "omni-flash-1.2",
                "prompt": "编辑边界测试",
                "parameters": {
                    "durationSeconds": 5, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "native",
                    "videoMode": "edit", "sourceVideoSha256": src_sha,
                },
                "outputCount": 1,
            },
        )
        self.assertEqual(st_q_ed, 200)
        q_ed = json.loads(raw_q_ed)
        base_meta_ed = {
            "attemptId": "att-ed-neg-1",
            "channel": "flow_video",
            "modelId": "omni-flash-1.2",
            "prompt": "编辑边界测试",
            "parameters": q_ed["parameters"],
            "outputCount": 1,
            "quoteId": q_ed["quoteId"],
            "maxCredits": 20,
            "unit": contract.VIDEO_CREDIT_UNIT,
        }

        # 5a) JSON POST /tasks 传 videoMode 必须拒绝 (400)
        st_json_vid, _, _ = uds_request(self.socket_path, "POST", "/tasks", base_meta_ed)
        self.assertEqual(st_json_vid, 400)

        # 5b) /quote 传 octet-stream 必须拒绝 (400)
        st_q_bin, _, _ = uds_binary_request(
            self.socket_path,
            "POST",
            "/quote",
            {"channel": "flow_video", "modelId": "omni-flash-1.2", "prompt": "p", "parameters": dict(base_vid), "outputCount": 1},
            src_bytes,
        )
        self.assertEqual(st_q_bin, 400)

        # 5c) 流式 SHA-256 不匹配 -> 400 且清理 .staging
        st_sha_mis, _, _ = uds_binary_request(
            self.socket_path, "POST", "/tasks", {**base_meta_ed, "attemptId": "att-ed-badsha"}, src_bytes + b"\x00"
        )
        self.assertEqual(st_sha_mis, 400)
        if (self.media_root / ".staging").exists():
            self.assertEqual(list((self.media_root / ".staging").iterdir()), [])

        # 5d) 元数据携带禁用字段 sourceVideoBase64 -> 400
        st_forb, _, _ = uds_binary_request(
            self.socket_path,
            "POST",
            "/tasks",
            {**base_meta_ed, "attemptId": "att-ed-forb", "sourceVideoBase64": "AAAA"},
            src_bytes,
        )
        self.assertEqual(st_forb, 400)

        # 5e) X-Frame-Metadata-Length > 256 KiB -> 413
        st_meta_big, _, _ = uds_binary_request(
            self.socket_path,
            "POST",
            "/tasks",
            {**base_meta_ed, "attemptId": "att-ed-bigmeta"},
            src_bytes,
            metadata_length_override=contract.MAX_BINARY_METADATA_BYTES + 1,
        )
        self.assertEqual(st_meta_big, 413)

        # 5f) quote 为 edit，submit 篡改为 extend -> 422 QUOTE_MISMATCH
        st_q_mis, _, raw_q_mis = uds_binary_request(
            self.socket_path,
            "POST",
            "/tasks",
            {
                **base_meta_ed,
                "attemptId": "att-ed-qmis",
                "parameters": {**q_ed["parameters"], "videoMode": "extend"},
            },
            src_bytes,
        )
        self.assertEqual(st_q_mis, 422)
        self.assertEqual(json.loads(raw_q_mis)["code"], "QUOTE_MISMATCH")

        # 5g) 超过 15.1s 的真实 MP4（16s）必须拒绝 (400) 并释放未消费报价且清理临时文件
        if shutil.which("ffmpeg") and shutil.which("ffprobe"):
            long_mp4 = make_test_mp4(self.tmp / "source_16s.mp4", duration_s=16, color="olive")
            long_bytes = long_mp4.read_bytes()
            long_sha = sha256_bytes(long_bytes)
            st_ql, _, raw_ql = uds_request(
                self.socket_path,
                "POST",
                "/quote",
                {
                    "channel": "flow_video",
                    "modelId": "omni-flash-1.2",
                    "prompt": "超长源视频拒收",
                    "parameters": {
                        "durationSeconds": 15, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "native",
                        "videoMode": "edit", "sourceVideoSha256": long_sha,
                    },
                    "outputCount": 1,
                },
            )
            self.assertEqual(st_ql, 200)
            ql = json.loads(raw_ql)
            st_long, _, raw_long = uds_binary_request(
                self.socket_path,
                "POST",
                "/tasks",
                {
                    "attemptId": "att-src-16s-rej",
                    "channel": "flow_video",
                    "modelId": "omni-flash-1.2",
                    "prompt": "超长源视频拒收",
                    "parameters": ql["parameters"],
                    "outputCount": 1,
                    "quoteId": ql["quoteId"],
                    "maxCredits": 20,
                    "unit": contract.VIDEO_CREDIT_UNIT,
                },
                long_bytes,
            )
            self.assertEqual(st_long, 400)
            self.assertEqual(json.loads(raw_long)["code"], "INVALID_INPUT")
            self.assertFalse((self.media_root / "att-src-16s-rej" / "inputs").exists())

        # 5h) 伪装为 MP4 的 WebM/EBML 字节必须拒绝 (400)
        fake_webm = b"\x1a\x45\xdf\xa3" + b"\x00" * 128
        webm_sha = sha256_bytes(fake_webm)
        st_qw, _, raw_qw = uds_request(
            self.socket_path,
            "POST",
            "/quote",
            {
                "channel": "flow_video",
                "modelId": "omni-flash-1.2",
                "prompt": "WebM 拒收",
                "parameters": {
                    "durationSeconds": 5, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "native",
                    "videoMode": "edit", "sourceVideoSha256": webm_sha,
                },
                "outputCount": 1,
            },
        )
        self.assertEqual(st_qw, 200)
        qw = json.loads(raw_qw)
        st_w, _, _ = uds_binary_request(
            self.socket_path,
            "POST",
            "/tasks",
            {
                "attemptId": "att-src-webm-rej",
                "channel": "flow_video",
                "modelId": "omni-flash-1.2",
                "prompt": "WebM 拒收",
                "parameters": qw["parameters"],
                "outputCount": 1,
                "quoteId": qw["quoteId"],
                "maxCredits": 20,
                "unit": contract.VIDEO_CREDIT_UNIT,
            },
            fake_webm,
        )
        self.assertEqual(st_w, 400)
        self.assertFalse((self.media_root / "att-src-webm-rej" / "inputs").exists())

    def test_historical_recovery_existing_file_restart_lost_staging_and_sha_guard(self) -> None:
        """Verify Phase 2 API recovery: existing verified output, startup .staging cleanup, restart recovery, SHA tamper guard, 404."""
        self.driver.quote_handler = None
        self.driver.submit_handler = None
        self.driver.query_handler = None

        # 1) 已有任务记录 + 成品文件存在：GET /tasks 与重放 POST /tasks 零驱动调用直接返回 200，流媒体通过 SHA-256 校验
        st_q, _, raw_q = uds_request(
            self.socket_path,
            "POST",
            "/quote",
            {
                "channel": "flow_video",
                "modelId": "omni-flash-1.2",
                "prompt": "历史任务恢复验证",
                "parameters": {"durationSeconds": 8, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "native"},
                "outputCount": 1,
            },
        )
        self.assertEqual(st_q, 200)
        q = json.loads(raw_q)
        create_body = {
            "attemptId": "att-hist-rec-1",
            "channel": "flow_video",
            "modelId": "omni-flash-1.2",
            "prompt": "历史任务恢复验证",
            "parameters": q["parameters"],
            "outputCount": 1,
            "quoteId": q["quoteId"],
            "maxCredits": 20,
            "unit": contract.VIDEO_CREDIT_UNIT,
        }
        st_c, _, raw_c = uds_request(self.socket_path, "POST", "/tasks", create_body)
        self.assertEqual(st_c, 200)
        orig_sha = json.loads(raw_c)["mediaSha256"]

        queries_before = len(self.driver.query_calls)
        submits_before = len(self.driver.submit_calls)
        st_g1, _, raw_g1 = uds_request(self.socket_path, "GET", "/tasks/att-hist-rec-1")
        self.assertEqual(st_g1, 200)
        self.assertEqual(json.loads(raw_g1)["state"], "succeeded")
        st_rep, _, _ = uds_request(self.socket_path, "POST", "/tasks", create_body)
        self.assertEqual(st_rep, 200)
        self.assertEqual(len(self.driver.query_calls), queries_before)
        self.assertEqual(len(self.driver.submit_calls), submits_before)

        # 2) 模拟容器异常重启遗留 .staging/*.mp4：新服务实例启动时自动清扫 .staging，保留历史 raw/ 与 tasks.db
        staging_dir = self.media_root / ".staging"
        staging_dir.mkdir(parents=True, exist_ok=True)
        stale_upload = staging_dir / "upload_crashed_mid_stream.mp4"
        stale_upload.write_bytes(b"stale-partial-upload")
        restarted_svc = api.FlowBrowserApiService(
            ledger=self.ledger,
            driver=self.driver,
            media_root=self.media_root,
            clock=lambda: self.now,
        )
        self.assertFalse(stale_upload.exists())
        self.assertTrue((self.media_root / "att-hist-rec-1" / "raw" / "raw.mp4").is_file())

        # 3) 重启后 output.mp4 丢失但受控 raw/ 文件完好且摘要一致 -> 只读 query 零重提复原 output.mp4
        out_mp4 = self.media_root / "att-hist-rec-1" / "output.mp4"
        raw_mp4 = self.media_root / "att-hist-rec-1" / "raw" / "raw.mp4"
        out_mp4.unlink()
        self.driver.query_handler = lambda req: api.UiTaskResult(
            state="succeeded",
            task_id=req.task_id,
            credits_quoted=20,
            media_path=raw_mp4,
            content_type="video/mp4",
            not_submitted=False,
        )
        st_rec, rec_payload = restarted_svc.handle_get_task("att-hist-rec-1")
        self.assertEqual(st_rec, 200)
        self.assertEqual(rec_payload["state"], "succeeded")
        self.assertEqual(rec_payload["mediaSha256"], orig_sha)
        self.assertTrue(out_mp4.is_file())
        self.assertEqual(len(self.driver.submit_calls), submits_before)

        # 4) 重启后 output.mp4 丢失且 raw/ 被异文件篡改 -> 严禁静默覆盖历史摘要，转 unknown + MEDIA_UNAVAILABLE
        out_mp4.unlink()
        other_mp4 = make_test_mp4(self.tmp / "tampered_other.mp4", duration_s=2, color="maroon")
        shutil.copy2(other_mp4, raw_mp4)
        st_tamper, tamper_payload = restarted_svc.handle_get_task("att-hist-rec-1")
        self.assertEqual(st_tamper, 200)
        self.assertEqual(tamper_payload["state"], "unknown")
        self.assertEqual(tamper_payload["code"], "MEDIA_UNAVAILABLE")
        self.assertFalse(out_mp4.exists())
        with self.assertRaises(api.ApiHttpError) as media_err:
            restarted_svc.resolve_verified_media("att-hist-rec-1")
        self.assertEqual((media_err.exception.status, media_err.exception.code), (404, "MEDIA_UNAVAILABLE"))

        # 5) 未登记 attemptId 明确返回 404 TASK_NOT_FOUND，绝不冒领其他任务
        st_404, _, raw_404 = uds_request(self.socket_path, "GET", "/tasks/att-does-not-exist")
        self.assertEqual(st_404, 404)
        self.assertEqual(json.loads(raw_404)["code"], "TASK_NOT_FOUND")
        self.driver.query_handler = None

    def test_source_video_duration_rounding_hd_cap_and_normal_mode_strictness(self) -> None:
        """UDS API must verify rounded source duration (1..15), enforce max(0, dur-10) hdMaxCredits, and keep normal 15/8 strict."""
        # 1) 普通文生/图生模式仍仅允许 15s / 旧 8s，传 10s 明确报 422 CAPABILITY_UNAVAILABLE
        st_norm_10, _, raw_norm_10 = uds_request(
            self.socket_path,
            "POST",
            "/quote",
            {
                "channel": "flow_video",
                "modelId": "omni-flash-1.2",
                "prompt": "普通模式不放开 10 秒",
                "parameters": {"durationSeconds": 10, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "native"},
                "outputCount": 1,
            },
        )
        self.assertEqual(st_norm_10, 422)
        self.assertEqual(json.loads(raw_norm_10)["code"], "CAPABILITY_UNAVAILABLE")

        # 2) 源视频 5s 实测片却谎报 durationSeconds=15 + hdMaxCredits=5 -> 二进制 POST /tasks 核对真实 ffprobe 后报 400 INVALID_INPUT
        src_5s = make_test_mp4(self.tmp / "api_src_5s.mp4", duration_s=5, color="navy")
        src_5s_bytes = src_5s.read_bytes()
        src_5s_sha = sha256_bytes(src_5s_bytes)
        st_q15, _, raw_q15 = uds_request(
            self.socket_path,
            "POST",
            "/quote",
            {
                "channel": "flow_video",
                "modelId": "omni-flash-1.2",
                "prompt": "谎报 15 秒扩展",
                "parameters": {
                    "durationSeconds": 15,
                    "aspectRatio": "16:9",
                    "resolution": "720p",
                    "audioMode": "native",
                    "videoMode": "extend",
                    "sourceVideoSha256": src_5s_sha,
                    "hdMaxCredits": 5,
                },
                "outputCount": 1,
            },
        )
        self.assertEqual(st_q15, 200)
        q15 = json.loads(raw_q15)
        st_mis, _, raw_mis = uds_binary_request(
            self.socket_path,
            "POST",
            "/tasks",
            {
                "attemptId": "att-api-src-dur-mismatch",
                "channel": "flow_video",
                "modelId": "omni-flash-1.2",
                "prompt": "谎报 15 秒扩展",
                "parameters": q15["parameters"],
                "outputCount": 1,
                "quoteId": q15["quoteId"],
                "maxCredits": 20,
                "unit": contract.VIDEO_CREDIT_UNIT,
            },
            src_5s_bytes,
        )
        self.assertEqual(st_mis, 400)
        mis_body = json.loads(raw_mis)
        self.assertEqual(mis_body["code"], "INVALID_INPUT")
        self.assertTrue(mis_body["notSubmitted"])

        # 3) 非整秒 9.6s 源视频 -> 四舍五入请求 durationSeconds=10，hdMaxCredits 上限为 0（1 拒收、0 放行）
        src_9p6 = make_test_mp4(self.tmp / "api_src_9p6s.mp4", duration_s=9.6, color="olive", fps=25)
        src_9p6_bytes = src_9p6.read_bytes()
        src_9p6_sha = sha256_bytes(src_9p6_bytes)
        st_bad_hd, _, raw_bad_hd = uds_request(
            self.socket_path,
            "POST",
            "/quote",
            {
                "channel": "flow_video",
                "modelId": "omni-flash-1.2",
                "prompt": "10 秒编辑超额 HD 预算",
                "parameters": {
                    "durationSeconds": 10,
                    "aspectRatio": "16:9",
                    "resolution": "720p",
                    "audioMode": "native",
                    "videoMode": "edit",
                    "sourceVideoSha256": src_9p6_sha,
                    "hdMaxCredits": 1,
                },
                "outputCount": 1,
            },
        )
        self.assertEqual(st_bad_hd, 400)
        self.assertEqual(json.loads(raw_bad_hd)["code"], "INVALID_INPUT")

        st_q10, _, raw_q10 = uds_request(
            self.socket_path,
            "POST",
            "/quote",
            {
                "channel": "flow_video",
                "modelId": "omni-flash-1.2",
                "prompt": "9.6 秒源片编辑",
                "parameters": {
                    "durationSeconds": 10,
                    "aspectRatio": "16:9",
                    "resolution": "720p",
                    "audioMode": "native",
                    "videoMode": "edit",
                    "sourceVideoSha256": src_9p6_sha,
                    "hdMaxCredits": 0,
                },
                "outputCount": 1,
            },
        )
        self.assertEqual(st_q10, 200)
        q10 = json.loads(raw_q10)
        st_ok10, _, raw_ok10 = uds_binary_request(
            self.socket_path,
            "POST",
            "/tasks",
            {
                "attemptId": "att-api-src-9p6s-ok",
                "channel": "flow_video",
                "modelId": "omni-flash-1.2",
                "prompt": "9.6 秒源片编辑",
                "parameters": q10["parameters"],
                "outputCount": 1,
                "quoteId": q10["quoteId"],
                "maxCredits": 20,
                "unit": contract.VIDEO_CREDIT_UNIT,
            },
            src_9p6_bytes,
        )
        self.assertEqual(st_ok10, 200)
        self.assertEqual(json.loads(raw_ok10)["state"], "succeeded")

        # 4) 半秒边界复现（视频轨 9.458s / 容器 9.54s）：必须按视频轨取整为 9s（接受 9s、拒绝 10s）；容器超 15100ms 即使视频轨 <=15s 亦拒收
        ffmpeg = shutil.which("ffmpeg")
        if ffmpeg:
            split_mp4 = self.tmp / "api_split_9458_954.mp4"
            subprocess.run(
                [
                    ffmpeg, "-y", "-hide_banner", "-loglevel", "error",
                    "-f", "lavfi", "-i", "color=c=navy:s=320x180:r=24:d=9.458333",
                    "-f", "lavfi", "-i", "sine=frequency=330:sample_rate=44100:duration=9.54",
                    "-map", "0:v", "-map", "1:a",
                    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac",
                    str(split_mp4),
                ],
                check=True,
            )
            split_bytes = split_mp4.read_bytes()
            split_sha = sha256_bytes(split_bytes)
            st_q9, _, raw_q9 = uds_request(
                self.socket_path,
                "POST",
                "/quote",
                {
                    "channel": "flow_video",
                    "modelId": "omni-flash-1.2",
                    "prompt": "视频轨 9.458s 按 9s 受理",
                    "parameters": {
                        "durationSeconds": 9,
                        "aspectRatio": "16:9",
                        "resolution": "720p",
                        "audioMode": "native",
                        "videoMode": "edit",
                        "sourceVideoSha256": split_sha,
                        "hdMaxCredits": 0,
                    },
                    "outputCount": 1,
                },
            )
            self.assertEqual(st_q9, 200)
            q9 = json.loads(raw_q9)
            st_ok9, _, raw_ok9 = uds_binary_request(
                self.socket_path,
                "POST",
                "/tasks",
                {
                    "attemptId": "att-api-split-9s-ok",
                    "channel": "flow_video",
                    "modelId": "omni-flash-1.2",
                    "prompt": "视频轨 9.458s 按 9s 受理",
                    "parameters": q9["parameters"],
                    "outputCount": 1,
                    "quoteId": q9["quoteId"],
                    "maxCredits": 20,
                    "unit": contract.VIDEO_CREDIT_UNIT,
                },
                split_bytes,
            )
            self.assertEqual(st_ok9, 200)
            self.assertEqual(json.loads(raw_ok9)["state"], "succeeded")

            st_q10_wrong, _, raw_q10_wrong = uds_request(
                self.socket_path,
                "POST",
                "/quote",
                {
                    "channel": "flow_video",
                    "modelId": "omni-flash-1.2",
                    "prompt": "误用容器 10s 应拒收",
                    "parameters": {
                        "durationSeconds": 10,
                        "aspectRatio": "16:9",
                        "resolution": "720p",
                        "audioMode": "native",
                        "videoMode": "edit",
                        "sourceVideoSha256": split_sha,
                        "hdMaxCredits": 0,
                    },
                    "outputCount": 1,
                },
            )
            self.assertEqual(st_q10_wrong, 200)
            q10_wrong = json.loads(raw_q10_wrong)
            st_rej10, _, raw_rej10 = uds_binary_request(
                self.socket_path,
                "POST",
                "/tasks",
                {
                    "attemptId": "att-api-split-10s-rej",
                    "channel": "flow_video",
                    "modelId": "omni-flash-1.2",
                    "prompt": "误用容器 10s 应拒收",
                    "parameters": q10_wrong["parameters"],
                    "outputCount": 1,
                    "quoteId": q10_wrong["quoteId"],
                    "maxCredits": 20,
                    "unit": contract.VIDEO_CREDIT_UNIT,
                },
                split_bytes,
            )
            self.assertEqual(st_rej10, 400)
            self.assertEqual(json.loads(raw_rej10)["code"], "INVALID_INPUT")

            # 容器 15.25s 超 15100ms（即便视频轨仅 15.0s）亦必须拒收
            cont_over_mp4 = self.tmp / "api_cont_over_15100.mp4"
            subprocess.run(
                [
                    ffmpeg, "-y", "-hide_banner", "-loglevel", "error",
                    "-f", "lavfi", "-i", "color=c=navy:s=320x180:r=10:d=15.0",
                    "-f", "lavfi", "-i", "sine=frequency=330:sample_rate=44100:duration=15.25",
                    "-map", "0:v", "-map", "1:a",
                    "-c:v", "libx264", "-preset", "ultrafast", "-pix_fmt", "yuv420p", "-c:a", "aac",
                    str(cont_over_mp4),
                ],
                check=True,
            )
            cont_over_bytes = cont_over_mp4.read_bytes()
            cont_over_sha = sha256_bytes(cont_over_bytes)
            st_q_over, _, raw_q_over = uds_request(
                self.socket_path,
                "POST",
                "/quote",
                {
                    "channel": "flow_video",
                    "modelId": "omni-flash-1.2",
                    "prompt": "容器超 15100ms 拒收",
                    "parameters": {
                        "durationSeconds": 15,
                        "aspectRatio": "16:9",
                        "resolution": "720p",
                        "audioMode": "native",
                        "videoMode": "edit",
                        "sourceVideoSha256": cont_over_sha,
                        "hdMaxCredits": 5,
                    },
                    "outputCount": 1,
                },
            )
            self.assertEqual(st_q_over, 200)
            q_over = json.loads(raw_q_over)
            st_rej_over, _, raw_rej_over = uds_binary_request(
                self.socket_path,
                "POST",
                "/tasks",
                {
                    "attemptId": "att-api-cont-over-15100",
                    "channel": "flow_video",
                    "modelId": "omni-flash-1.2",
                    "prompt": "容器超 15100ms 拒收",
                    "parameters": q_over["parameters"],
                    "outputCount": 1,
                    "quoteId": q_over["quoteId"],
                    "maxCredits": 20,
                    "unit": contract.VIDEO_CREDIT_UNIT,
                },
                cont_over_bytes,
            )
            self.assertEqual(st_rej_over, 400)
            self.assertEqual(json.loads(raw_rej_over)["code"], "INVALID_INPUT")

    def test_uds_quote_disconnect_persists_quote_and_logs_once_without_second_500(self) -> None:
        # 复现真实 /quote 耗时超出客户端超时、对端已关闭 UDS 时的回写断连：
        # 必须保留已入库报价、不重试驱动、只记录一次断连原因类别（无载荷）、不触发二次 500 或未捕获 traceback。
        entered = threading.Event()
        release = threading.Event()
        done_writing = threading.Event()
        secret_prompt = "SECRET_PROMPT_DO_NOT_LOG_9911"

        def slow_quote(req: api.UiQuoteRequest) -> api.UiQuoteResult:
            entered.set()
            release.wait(timeout=5.0)
            return api.UiQuoteResult(
                channel=req.channel,
                credits=60,
                output_count=1,
                unit=contract.VIDEO_CREDIT_UNIT,
                parameters=dict(req.parameters),
                observed_balance=23335,
            )

        self.driver.quote_handler = slow_quote
        send_statuses: list[int] = []
        handle_errors: list[Any] = []
        orig_send_json = api._FlowUdsRequestHandler._send_json
        orig_handle_error = self.server._httpd.handle_error

        def tracked_send_json(handler: api._FlowUdsRequestHandler, status: int, body: dict[str, Any]) -> None:
            send_statuses.append(status)
            try:
                orig_send_json(handler, status, body)
            finally:
                done_writing.set()

        def tracked_handle_error(request: Any, client_address: Any) -> None:
            handle_errors.append((request, client_address))
            orig_handle_error(request, client_address)

        payload = json.dumps(
            {
                "channel": "flow_video",
                "modelId": "omni-flash-1.2",
                "prompt": secret_prompt,
                "parameters": {"durationSeconds": 15, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "native"},
                "outputCount": 1,
            }
        ).encode("utf-8")
        raw_http = (
            b"POST /quote HTTP/1.1\r\n"
            b"Host: localhost\r\n"
            b"Content-Type: application/json\r\n"
            + f"Content-Length: {len(payload)}\r\n\r\n".encode("ascii")
            + payload
        )

        err_buf = io.StringIO()
        with (
            mock.patch.object(api._FlowUdsRequestHandler, "_send_json", tracked_send_json),
            mock.patch.object(self.server._httpd, "handle_error", tracked_handle_error),
            mock.patch.object(sys, "stderr", err_buf),
        ):
            sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            sock.settimeout(5.0)
            sock.connect(str(self.socket_path))
            sock.sendall(raw_http)
            self.assertTrue(entered.wait(timeout=5.0))
            # 模拟客户端等待超时后彻底关闭 UDS 连接
            sock.close()
            release.set()
            self.assertTrue(done_writing.wait(timeout=5.0))
            # 留出极短窗口确认不会再触发二次 500 或 server handle_error
            time.sleep(0.05)

        self.assertEqual(handle_errors, [])
        self.assertEqual(send_statuses, [200])
        self.assertEqual(len(self.driver.quote_calls), 1)

        with sqlite3.connect(self.state_dir / "tasks.db") as conn:
            conn.row_factory = sqlite3.Row
            rows = conn.execute("SELECT credits, observed_balance, used_by_attempt_id FROM flow_quotes").fetchall()
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]["credits"], 60)
        self.assertEqual(rows[0]["observed_balance"], 23335)
        self.assertIsNone(rows[0]["used_by_attempt_id"])

        stderr_text = err_buf.getvalue()
        self.assertNotIn("http_dispatch", stderr_text)
        self.assertNotIn("INTERNAL_ERROR", stderr_text)
        self.assertNotIn(secret_prompt, stderr_text)
        self.assertNotIn("Traceback", stderr_text)
        disconnect_lines = [line for line in stderr_text.splitlines() if "response_disconnect" in line]
        self.assertEqual(len(disconnect_lines), 1)
        self.assertRegex(disconnect_lines[0], r"context=send_json exc=(BrokenPipeError|ConnectionResetError)")

        # 断连后服务与连接信号量仍保持健康
        st_health, _, raw_health = uds_request(self.socket_path, "GET", "/health")
        self.assertEqual(st_health, 200)
        self.assertEqual(json.loads(raw_health), {"status": "ok", "transport": "unix"})

    def test_uds_write_broken_pipe_and_connection_reset_on_json_and_media(self) -> None:
        # 分别确定性复现 wfile.write 抛 BrokenPipeError 与 ConnectionResetError：
        # /quote、/tasks 与 /tasks/{id}/media 均只记录一次原因类别、无载荷、不二次写 500、不改任务状态、不重试业务。
        secret_prompt = "TOP_SECRET_VIDEO_PROMPT_XYZ"

        class _FailingWriter:
            def __init__(self, exc: BaseException, *, fail_on_call: int = 1) -> None:
                self._exc = exc
                self._fail_on_call = fail_on_call
                self.calls = 0

            def write(self, _data: bytes) -> int:
                self.calls += 1
                if self.calls >= self._fail_on_call:
                    raise self._exc
                return len(_data)

            def flush(self) -> None:
                return None

        def build_handler(method: str, route: str, body: dict[str, Any] | None, writer: _FailingWriter) -> api._FlowUdsRequestHandler:
            handler = api._FlowUdsRequestHandler.__new__(api._FlowUdsRequestHandler)
            handler.server = self.server._httpd
            handler.path = route
            handler.command = method
            handler.request_version = "HTTP/1.1"
            handler.requestline = f"{method} {route} HTTP/1.1"
            handler.close_connection = False
            raw_body = json.dumps(body).encode("utf-8") if body is not None else b""
            hdr_lines = [f"Content-Length: {len(raw_body)}\r\n"]
            if body is not None:
                hdr_lines.append("Content-Type: application/json\r\n")
            handler.headers = http.client.parse_headers(io.BytesIO("".join(hdr_lines).encode("ascii")))
            handler.rfile = io.BytesIO(raw_body)
            handler.wfile = writer  # type: ignore[assignment]
            return handler

        for idx, disconnect_exc in enumerate(
            (BrokenPipeError(32, "Broken pipe"), ConnectionResetError(104, "Connection reset by peer")),
            start=1,
        ):
            with self.subTest(exc=type(disconnect_exc).__name__):
                # 1) POST /quote 写回（body 写入阶段）断连
                quote_calls_before = len(self.driver.quote_calls)
                quote_statuses: list[int] = []
                orig_send_json = api._FlowUdsRequestHandler._send_json

                def spy_send_json(h: api._FlowUdsRequestHandler, status: int, body: dict[str, Any]) -> None:
                    quote_statuses.append(status)
                    orig_send_json(h, status, body)

                writer_q = _FailingWriter(disconnect_exc, fail_on_call=2)
                handler_q = build_handler(
                    "POST",
                    "/quote",
                    {
                        "channel": "flow_video",
                        "modelId": "omni-flash-1.2",
                        "prompt": f"{secret_prompt}-{idx}",
                        "parameters": {"durationSeconds": 15, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "native"},
                        "outputCount": 1,
                    },
                    writer_q,
                )
                err_q = io.StringIO()
                with (
                    mock.patch.object(api._FlowUdsRequestHandler, "_send_json", spy_send_json),
                    mock.patch.object(sys, "stderr", err_q),
                ):
                    handler_q._dispatch("POST")

                self.assertEqual(quote_statuses, [200])
                self.assertTrue(handler_q.close_connection)
                self.assertEqual(len(self.driver.quote_calls), quote_calls_before + 1)
                self.assertEqual(
                    err_q.getvalue().strip(),
                    f"[flow-browser-api] response_disconnect context=send_json exc={type(disconnect_exc).__name__}",
                )
                self.assertNotIn(secret_prompt, err_q.getvalue())

                # 取出刚入库的 quoteId，继续测试 POST /tasks 回写断连时不改任务状态也不重提
                with sqlite3.connect(self.state_dir / "tasks.db") as conn:
                    quote_id = conn.execute(
                        "SELECT quote_id FROM flow_quotes ORDER BY rowid DESC LIMIT 1"
                    ).fetchone()[0]

                attempt_id = f"att-disconnect-{idx}"
                submit_calls_before = len(self.driver.submit_calls)
                task_statuses: list[int] = []

                def spy_task_send(h: api._FlowUdsRequestHandler, status: int, body: dict[str, Any]) -> None:
                    task_statuses.append(status)
                    orig_send_json(h, status, body)

                writer_t = _FailingWriter(disconnect_exc, fail_on_call=1)
                handler_t = build_handler(
                    "POST",
                    "/tasks",
                    {
                        "attemptId": attempt_id,
                        "channel": "flow_video",
                        "modelId": "omni-flash-1.2",
                        "prompt": f"{secret_prompt}-{idx}",
                        "parameters": {"durationSeconds": 15, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "native"},
                        "outputCount": 1,
                        "quoteId": quote_id,
                        "maxCredits": 20,
                        "unit": contract.VIDEO_CREDIT_UNIT,
                    },
                    writer_t,
                )
                err_t = io.StringIO()
                with (
                    mock.patch.object(api._FlowUdsRequestHandler, "_send_json", spy_task_send),
                    mock.patch.object(sys, "stderr", err_t),
                ):
                    handler_t._dispatch("POST")

                self.assertEqual(task_statuses, [200])
                self.assertTrue(handler_t.close_connection)
                self.assertEqual(len(self.driver.submit_calls), submit_calls_before + 1)
                self.assertEqual(
                    err_t.getvalue().strip(),
                    f"[flow-browser-api] response_disconnect context=send_json exc={type(disconnect_exc).__name__}",
                )
                # 通过正常 GET /tasks/{attemptId} 核实任务仍保持 succeeded，未因回写断连改变状态
                st_get, _, raw_get = uds_request(self.socket_path, "GET", f"/tasks/{attempt_id}")
                self.assertEqual(st_get, 200)
                self.assertEqual(json.loads(raw_get)["state"], "succeeded")

                # 2) GET /tasks/{attemptId}/media 流式写回 chunk 时断连：只记一次 send_media，不发二次 500
                media_json_calls: list[int] = []

                def spy_media_json(h: api._FlowUdsRequestHandler, status: int, body: dict[str, Any]) -> None:
                    media_json_calls.append(status)
                    orig_send_json(h, status, body)

                writer_m = _FailingWriter(disconnect_exc, fail_on_call=2)
                handler_m = build_handler("GET", f"/tasks/{attempt_id}/media", None, writer_m)
                err_m = io.StringIO()
                with (
                    mock.patch.object(api._FlowUdsRequestHandler, "_send_json", spy_media_json),
                    mock.patch.object(sys, "stderr", err_m),
                ):
                    handler_m._dispatch("GET")

                self.assertEqual(media_json_calls, [])
                self.assertTrue(handler_m.close_connection)
                self.assertEqual(
                    err_m.getvalue().strip(),
                    f"[flow-browser-api] response_disconnect context=send_media exc={type(disconnect_exc).__name__}",
                )
                st_get2, _, raw_get2 = uds_request(self.socket_path, "GET", f"/tasks/{attempt_id}")
                self.assertEqual(st_get2, 200)
                self.assertEqual(json.loads(raw_get2)["state"], "succeeded")

    def test_uds_client_half_close_shut_wr_still_receives_quote(self) -> None:
        # 发送端半关闭（SHUT_WR）仍等待响应时，绝不能据此放弃已授权请求。
        self.driver.quote_handler = lambda req: api.UiQuoteResult(
            channel=req.channel,
            credits=60,
            output_count=1,
            unit=contract.VIDEO_CREDIT_UNIT,
            parameters=dict(req.parameters),
            observed_balance=23335,
        )
        payload = json.dumps(
            {
                "channel": "flow_video",
                "modelId": "omni-flash-1.2",
                "prompt": "半关闭后仍等待报价",
                "parameters": {"durationSeconds": 15, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "native"},
                "outputCount": 1,
            }
        ).encode("utf-8")
        raw_http = (
            b"POST /quote HTTP/1.1\r\n"
            b"Host: localhost\r\n"
            b"Content-Type: application/json\r\n"
            + f"Content-Length: {len(payload)}\r\n\r\n".encode("ascii")
            + payload
        )
        sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        sock.settimeout(5.0)
        try:
            sock.connect(str(self.socket_path))
            sock.sendall(raw_http)
            sock.shutdown(socket.SHUT_WR)
            chunks: list[bytes] = []
            while chunk := sock.recv(65536):
                chunks.append(chunk)
        finally:
            sock.close()
        response_bytes = b"".join(chunks)
        header_part, _, body_part = response_bytes.partition(b"\r\n\r\n")
        self.assertTrue(header_part.startswith(b"HTTP/1.1 200 "))
        parsed = json.loads(body_part.decode("utf-8"))
        self.assertEqual(parsed["credits"], 60)
        self.assertEqual(parsed["observedBalance"], 23335)

    def test_non_write_business_and_internal_pipe_errors_still_return_expected_http_errors(self) -> None:
        # 1) 业务错误 ApiHttpError 仍正常映射与返回，绝不吞错
        def fail_quote(_req: api.UiQuoteRequest) -> api.UiQuoteResult:
            raise api.UiDriverError("QUOTE_UNAVAILABLE", not_submitted=True)

        self.driver.quote_handler = fail_quote
        st_biz, _, raw_biz = uds_request(
            self.socket_path,
            "POST",
            "/quote",
            {
                "channel": "flow_video",
                "modelId": "omni-flash-1.2",
                "prompt": "业务报价不可用验证",
                "parameters": {"durationSeconds": 15, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "native"},
                "outputCount": 1,
            },
        )
        self.assertEqual(st_biz, 422)
        biz_body = json.loads(raw_biz)
        self.assertEqual(biz_body["code"], "QUOTE_UNAVAILABLE")
        self.assertEqual(biz_body["state"], "quote_unavailable")
        self.assertIs(biz_body["notSubmitted"], True)
        self.assertNotIn("raw upstream secret text", raw_biz.decode("utf-8"))

        # 2) 非写回阶段抛出 BrokenPipeError / ConnectionResetError / RuntimeError 不得被当作客户端写回断连截获
        for exc in (
            BrokenPipeError(32, "internal subprocess pipe SECRET_DETAIL"),
            ConnectionResetError(104, "internal upstream reset SECRET_DETAIL"),
            RuntimeError("unexpected internal boom SECRET_DETAIL"),
        ):
            with self.subTest(exc=type(exc).__name__):
                err_buf = io.StringIO()
                with (
                    mock.patch.object(self.service, "handle_get_task", side_effect=exc),
                    mock.patch.object(sys, "stderr", err_buf),
                ):
                    st_err, _, raw_err = uds_request(self.socket_path, "GET", "/tasks/att-internal-check")
                self.assertEqual(st_err, 500)
                self.assertEqual(json.loads(raw_err), {"code": "INTERNAL_ERROR"})
                stderr_text = err_buf.getvalue()
                self.assertIn(f"error context=http_dispatch exc={type(exc).__name__}", stderr_text)
                self.assertNotIn("response_disconnect", stderr_text)
                self.assertNotIn("SECRET_DETAIL", stderr_text)

        # 3) /tasks/{id}/media 阶段若在 resolve_verified_media / 打开本地文件时抛 BrokenPipeError，仍正常回 500
        err_media = io.StringIO()
        with (
            mock.patch.object(self.service, "resolve_verified_media", side_effect=BrokenPipeError(32, "disk pipe")),
            mock.patch.object(sys, "stderr", err_media),
        ):
            st_m, _, raw_m = uds_request(self.socket_path, "GET", "/tasks/att-media-internal-err/media")
        self.assertEqual(st_m, 500)
        self.assertEqual(json.loads(raw_m), {"code": "INTERNAL_ERROR"})
        self.assertIn("error context=http_dispatch exc=BrokenPipeError", err_media.getvalue())
        self.assertNotIn("response_disconnect", err_media.getvalue())

    def test_first_frame_unavailable_capability_hint_allowlist_on_quote_and_pre_submit(self) -> None:
        """UDS /quote and pre-submit /tasks forward ONLY allowlisted capabilityHint and strip arbitrary strings."""
        sha = "a1b2c3d4" + "0" * 56
        quote_body = {
            "channel": "flow_video",
            "modelId": "omni-flash-1.2",
            "prompt": "首帧暂缺提示核价验证",
            "parameters": {
                "durationSeconds": 15,
                "aspectRatio": "16:9",
                "resolution": "720p",
                "audioMode": "native",
                "imageInputs": [{"role": "first_frame", "sha256": sha}],
            },
            "outputCount": 1,
        }

        def raise_hinted(hint: str | None) -> Any:
            def _handler(_req: Any) -> Any:
                err = api.UiDriverError("CAPABILITY_UNAVAILABLE", not_submitted=True)
                if hint is not None:
                    err.capability_hint = hint  # type: ignore[attr-defined]
                raise err

            return _handler

        # 1) /quote 白名单提示透传
        self.driver.quote_handler = raise_hinted("first_frame_slot_unavailable")
        st_ok, _, raw_ok = uds_request(self.socket_path, "POST", "/quote", quote_body)
        self.assertEqual(st_ok, 422)
        body_ok = json.loads(raw_ok)
        self.assertEqual(body_ok["code"], "CAPABILITY_UNAVAILABLE")
        self.assertIs(body_ok["notSubmitted"], True)
        self.assertEqual(body_ok.get("capabilityHint"), "first_frame_slot_unavailable")

        # 2) /quote 非白名单提示严格剥离，零原文泄露
        self.driver.quote_handler = raise_hinted("RAW_SECRET_PAGE_TEXT https://leak.example")
        st_strip, _, raw_strip = uds_request(self.socket_path, "POST", "/quote", quote_body)
        self.assertEqual(st_strip, 422)
        body_strip = json.loads(raw_strip)
        self.assertNotIn("capabilityHint", body_strip)
        self.assertNotIn("RAW_SECRET_PAGE_TEXT", raw_strip.decode("utf-8"))

        # 3) /tasks 提交前拒绝同样仅透传白名单提示，并过滤非法提示
        self.driver.quote_handler = None
        img_bytes = make_test_png(self.tmp / "ff_hint.png").read_bytes()
        img_sha = sha256_bytes(img_bytes)
        img_b64 = base64.b64encode(img_bytes).decode("ascii")
        for tag, hint_val, expect_hint in (
            ("allow", "first_frame_slot_unavailable", "first_frame_slot_unavailable"),
            ("strip", "LEAK_UNEXPECTED_HINT", None),
        ):
            st_q, _, raw_q = uds_request(
                self.socket_path,
                "POST",
                "/quote",
                {
                    "channel": "flow_video",
                    "modelId": "omni-flash-1.2",
                    "prompt": f"提交前首帧提示-{tag}",
                    "parameters": {
                        "durationSeconds": 15,
                        "aspectRatio": "16:9",
                        "resolution": "720p",
                        "audioMode": "native",
                        "imageInputs": [{"role": "first_frame", "sha256": img_sha}],
                    },
                    "outputCount": 1,
                },
            )
            self.assertEqual(st_q, 200)
            q_json = json.loads(raw_q)
            self.driver.submit_handler = raise_hinted(hint_val)
            st_t, _, raw_t = uds_request(
                self.socket_path,
                "POST",
                "/tasks",
                {
                    "attemptId": f"att-ff-hint-{tag}",
                    "channel": "flow_video",
                    "modelId": "omni-flash-1.2",
                    "prompt": f"提交前首帧提示-{tag}",
                    "parameters": q_json["parameters"],
                    "outputCount": 1,
                    "quoteId": q_json["quoteId"],
                    "maxCredits": 20,
                    "unit": contract.VIDEO_CREDIT_UNIT,
                    "images": [{"role": "first_frame", "mimeType": "image/png", "dataBase64": img_b64}],
                },
            )
            self.assertEqual(st_t, 422)
            t_json = json.loads(raw_t)
            self.assertEqual(t_json["code"], "CAPABILITY_UNAVAILABLE")
            self.assertIs(t_json["notSubmitted"], True)
            if expect_hint is not None:
                self.assertEqual(t_json.get("capabilityHint"), expect_hint)
            else:
                self.assertNotIn("capabilityHint", t_json)
                self.assertNotIn("LEAK_UNEXPECTED_HINT", raw_t.decode("utf-8"))
        self.driver.submit_handler = None

    def test_quote_batch_six_same_spec_pure_text_video_single_read_independent_claim_and_no_cross_proposal_cache(self) -> None:
        """Same-spec 6-shot pure-text flow_video x1 reads webpage once, freezes independent quoteId/digest/single-claim, and never caches across proposals."""
        live_price = {"credits": 60, "balance": 24000}

        def priced_driver_quote(req: api.UiQuoteRequest) -> api.UiQuoteResult:
            return api.UiQuoteResult(
                channel=req.channel,
                credits=live_price["credits"],
                unit=contract.VIDEO_CREDIT_UNIT,
                output_count=1,
                parameters={**req.parameters, "outputCount": 1},
                quote_id="qt-driver-fixed-should-not-share",
                observed_balance=live_price["balance"],
                expires_at="2026-12-03T18:00:00Z",
            )

        self.driver.quote_handler = priced_driver_quote
        self.driver.quote_calls.clear()
        self.driver.submit_calls.clear()
        secret_prompts = [
            f"SECRET_SLEEP_EIGHT_HOURS_SHOT_{idx}: 深夜卧室窗帘轻拂镜头{idx}"
            for idx in range(1, 7)
        ]
        base_params = {
            "durationSeconds": 15,
            "aspectRatio": "16:9",
            "resolution": "720p",
            "audioMode": "native",
            "hdMaxCredits": 5,
        }
        batch_items = [
            {
                "itemId": f"q-{idx}",
                "channel": "flow_video",
                "modelId": "omni-flash-1.2",
                "prompt": prompt,
                "parameters": dict(base_params),
                "outputCount": 1,
            }
            for idx, prompt in enumerate(secret_prompts)
        ]

        err_buf = io.StringIO()
        with mock.patch.object(sys, "stderr", err_buf):
            st_batch, _, raw_batch = uds_request(
                self.socket_path,
                "POST",
                "/quotes/batch",
                {"items": batch_items},
            )
        self.assertEqual(st_batch, 200)
        self.assertEqual(len(self.driver.quote_calls), 1, "同规格6镜纯文本 flow_video x1 必须只触发1次网页实测")

        parsed = json.loads(raw_batch)
        quotes = parsed["quotes"]
        self.assertEqual(len(quotes), 6)
        self.assertEqual([q["itemId"] for q in quotes], [f"q-{i}" for i in range(6)])
        self.assertEqual(parsed["diagnostics"]["itemCount"], 6)
        self.assertEqual(parsed["diagnostics"]["groupCount"], 1)
        self.assertEqual(parsed["diagnostics"]["driverCalls"], 1)
        self.assertEqual(parsed["diagnostics"]["sharedHits"], 5)
        self.assertIsInstance(parsed["diagnostics"]["durationMs"], int)
        self.assertGreaterEqual(parsed["diagnostics"]["durationMs"], 0)

        # 低成本耗时诊断输出到 stderr，绝不泄漏任何 prompt 内容。
        diag_log = err_buf.getvalue()
        self.assertIn("[flow-browser-api] quote_batch status=ok items=6 groups=1 driver_calls=1 shared=5 duration_ms=", diag_log)
        for prompt in secret_prompts:
            self.assertNotIn(prompt, diag_log)
            self.assertNotIn("SECRET_SLEEP_EIGHT_HOURS", diag_log)
            self.assertNotIn(prompt, raw_batch.decode("utf-8"))

        # 每镜独立 quoteId、独立 inputDigest、完整冻结价与有效期。
        quote_ids = [q["quoteId"] for q in quotes]
        digests = [q["inputDigest"] for q in quotes]
        self.assertEqual(len(set(quote_ids)), 6, "即使驱动返回固定 quote_id，6镜也必须拥有互不相同的不可复用 quoteId")
        self.assertEqual(len(set(digests)), 6, "不同 prompt 必须生成独立 inputDigest")
        for idx, (q, prompt) in enumerate(zip(quotes, secret_prompts, strict=True)):
            expected_params = {**base_params, "modelId": "omni-flash-1.2", "outputCount": 1}
            expected_digest = api.compute_input_digest(
                channel="flow_video",
                model_id="omni-flash-1.2",
                prompt=prompt,
                parameters=expected_params,
            )
            self.assertEqual(q["inputDigest"], expected_digest)
            self.assertEqual(q["credits"], 60)
            self.assertEqual(q["unit"], contract.VIDEO_CREDIT_UNIT)
            self.assertEqual(q["outputCount"], 1)
            self.assertEqual(q["observedBalance"], 24000)
            self.assertEqual(q["expiresAt"], "2026-12-03T18:00:00Z")
            self.assertEqual(q["parameters"], expected_params, f"shot {idx} parameters mismatch")

        # 跨镜串用 quoteId 必须报 QUOTE_MISMATCH，不提交不认领。
        st_mismatch, _, raw_mismatch = uds_request(
            self.socket_path,
            "POST",
            "/tasks",
            {
                "attemptId": "att-batch-mismatch",
                "channel": "flow_video",
                "modelId": "omni-flash-1.2",
                "prompt": secret_prompts[1],
                "parameters": quotes[1]["parameters"],
                "outputCount": 1,
                "quoteId": quotes[0]["quoteId"],
                "maxCredits": 60,
                "unit": contract.VIDEO_CREDIT_UNIT,
            },
        )
        self.assertEqual(st_mismatch, 422)
        self.assertEqual(json.loads(raw_mismatch)["code"], "QUOTE_MISMATCH")
        self.assertEqual(len(self.driver.submit_calls), 0)

        # 镜 0 使用自己的 quoteId 正常认领并提交；另一 attempt 复用同一 quoteId 必须 409 CONFLICT。
        st_ok0, _, _ = uds_request(
            self.socket_path,
            "POST",
            "/tasks",
            {
                "attemptId": "att-batch-shot-0",
                "channel": "flow_video",
                "modelId": "omni-flash-1.2",
                "prompt": secret_prompts[0],
                "parameters": quotes[0]["parameters"],
                "outputCount": 1,
                "quoteId": quotes[0]["quoteId"],
                "maxCredits": 60,
                "unit": contract.VIDEO_CREDIT_UNIT,
            },
        )
        self.assertEqual(st_ok0, 200)
        st_dup_claim, _, raw_dup_claim = uds_request(
            self.socket_path,
            "POST",
            "/tasks",
            {
                "attemptId": "att-batch-shot-0-reuse",
                "channel": "flow_video",
                "modelId": "omni-flash-1.2",
                "prompt": secret_prompts[0],
                "parameters": quotes[0]["parameters"],
                "outputCount": 1,
                "quoteId": quotes[0]["quoteId"],
                "maxCredits": 60,
                "unit": contract.VIDEO_CREDIT_UNIT,
            },
        )
        self.assertEqual(st_dup_claim, 409)
        self.assertEqual(json.loads(raw_dup_claim)["code"], "CONFLICT")

        # 其余 5 镜分别用各自 quoteId 独立认领，全部成功且仍保留生成前原有实时复验/预算检查（如低于冻结价直接 PRICE_EXCEEDED）。
        st_low_budget, _, raw_low_budget = uds_request(
            self.socket_path,
            "POST",
            "/tasks",
            {
                "attemptId": "att-batch-shot-1-low-budget",
                "channel": "flow_video",
                "modelId": "omni-flash-1.2",
                "prompt": secret_prompts[1],
                "parameters": quotes[1]["parameters"],
                "outputCount": 1,
                "quoteId": quotes[1]["quoteId"],
                "maxCredits": 55,
                "unit": contract.VIDEO_CREDIT_UNIT,
            },
        )
        self.assertEqual(st_low_budget, 422)
        self.assertEqual(json.loads(raw_low_budget)["code"], "PRICE_EXCEEDED")

        for idx in range(1, 6):
            st_ok, _, _ = uds_request(
                self.socket_path,
                "POST",
                "/tasks",
                {
                    "attemptId": f"att-batch-shot-{idx}",
                    "channel": "flow_video",
                    "modelId": "omni-flash-1.2",
                    "prompt": secret_prompts[idx],
                    "parameters": quotes[idx]["parameters"],
                    "outputCount": 1,
                    "quoteId": quotes[idx]["quoteId"],
                    "maxCredits": 60,
                    "unit": contract.VIDEO_CREDIT_UNIT,
                },
            )
            self.assertEqual(st_ok, 200)
        self.assertEqual(len(self.driver.submit_calls), 6)

        # 严禁跨提案缓存：网页实时价格变为 75 后，下一提案同规格 6 镜必须重新实测并冻结新价 75。
        live_price["credits"] = 75
        live_price["balance"] = 23640
        st_batch2, _, raw_batch2 = uds_request(
            self.socket_path,
            "POST",
            "/quotes/batch",
            {"items": batch_items},
        )
        self.assertEqual(st_batch2, 200)
        self.assertEqual(len(self.driver.quote_calls), 2, "下一提案绝不能复用上一提案报价缓存")
        quotes2 = json.loads(raw_batch2)["quotes"]
        self.assertTrue(all(q["credits"] == 75 for q in quotes2))
        self.assertTrue(all(q["observedBalance"] == 23640 for q in quotes2))
        self.assertTrue(set(q["quoteId"] for q in quotes2).isdisjoint(set(quote_ids)))
        self.driver.quote_handler = None

    def test_quote_batch_does_not_share_across_specs_media_music_non_x1_or_drifted_driver_result(self) -> None:
        """Different specs, images, source videos, videoMode, music, outputCount!=1, and non-x1 page results never share quotes."""
        self.driver.quote_handler = None
        self.driver.quote_calls.clear()
        sha_img = "1" * 64
        sha_vid = "2" * 64

        # 1) 异规格不复用，且即使在列表中被异规格/媒体隔开，同规格纯文本 x1 仍正确按规格分组。
        mixed_items = [
            # 组 A: 15s 16:9 native hd=5 (共 2 镜 -> 1 次读价)
            {"itemId": "a1", "channel": "flow_video", "modelId": "omni-flash-1.2", "prompt": "组A第1镜",
             "parameters": {"durationSeconds": 15, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "native", "hdMaxCredits": 5}, "outputCount": 1},
            # 异时长: 8s 16:9 native hd=0 (1 次读价)
            {"itemId": "b1", "channel": "flow_video", "modelId": "omni-flash-1.2", "prompt": "8秒规格",
             "parameters": {"durationSeconds": 8, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "native", "hdMaxCredits": 0}, "outputCount": 1},
            # 异画幅: 15s 9:16 native hd=5 (1 次读价)
            {"itemId": "c1", "channel": "flow_video", "modelId": "omni-flash-1.2", "prompt": "竖屏规格",
             "parameters": {"durationSeconds": 15, "aspectRatio": "9:16", "resolution": "720p", "audioMode": "native", "hdMaxCredits": 5}, "outputCount": 1},
            # 异音轨: 15s 16:9 none hd=5 (1 次读价)
            {"itemId": "d1", "channel": "flow_video", "modelId": "omni-flash-1.2", "prompt": "无声规格",
             "parameters": {"durationSeconds": 15, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "none", "hdMaxCredits": 5}, "outputCount": 1},
            # 异高清预算: 15s 16:9 native hd=0 (1 次读价)
            {"itemId": "e1", "channel": "flow_video", "modelId": "omni-flash-1.2", "prompt": "零高清预算规格",
             "parameters": {"durationSeconds": 15, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "native", "hdMaxCredits": 0}, "outputCount": 1},
            # 异高清预算缺省: 15s 16:9 native (无 hdMaxCredits，1 次读价)
            {"itemId": "f1", "channel": "flow_video", "modelId": "omni-flash-1.2", "prompt": "缺省高清预算规格",
             "parameters": {"durationSeconds": 15, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "native"}, "outputCount": 1},
            # 同规格组 A 第 2 镜（应命中组 A 共享，0 次额外读价）
            {"itemId": "a2", "channel": "flow_video", "modelId": "omni-flash-1.2", "prompt": "组A第2镜",
             "parameters": {"durationSeconds": 15, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "native", "hdMaxCredits": 5}, "outputCount": 1},
            # 2 镜相同参考图：绝不复用 (2 次读价)
            {"itemId": "img1", "channel": "flow_video", "modelId": "omni-flash-1.2", "prompt": "参考图第1镜",
             "parameters": {"durationSeconds": 15, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "native",
                            "imageInputs": [{"role": "reference", "sha256": sha_img}]}, "outputCount": 1},
            {"itemId": "img2", "channel": "flow_video", "modelId": "omni-flash-1.2", "prompt": "参考图第2镜",
             "parameters": {"durationSeconds": 15, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "native",
                            "imageInputs": [{"role": "reference", "sha256": sha_img}]}, "outputCount": 1},
            # 2 镜相同源视频 edit：绝不复用 (2 次读价)
            {"itemId": "sv1", "channel": "flow_video", "modelId": "omni-flash-1.2", "prompt": "源视频编辑1",
             "parameters": {"durationSeconds": 10, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "native",
                            "videoMode": "edit", "sourceVideoSha256": sha_vid}, "outputCount": 1},
            {"itemId": "sv2", "channel": "flow_video", "modelId": "omni-flash-1.2", "prompt": "源视频编辑2",
             "parameters": {"durationSeconds": 10, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "native",
                            "videoMode": "edit", "sourceVideoSha256": sha_vid}, "outputCount": 1},
            # 2 首相同规格音乐：绝不复用 (2 次读价)
            {"itemId": "m1", "channel": "flow_music", "modelId": "flow-lyria", "prompt": "音乐第1首",
             "parameters": {"format": "wav", "durationSeconds": 30}, "outputCount": 1},
            {"itemId": "m2", "channel": "flow_music", "modelId": "flow-lyria", "prompt": "音乐第2首",
             "parameters": {"format": "wav", "durationSeconds": 30}, "outputCount": 1},
            # 2 镜非 x1 (outputCount=2)：绝不复用 (2 次读价)
            {"itemId": "x2a", "channel": "flow_video", "modelId": "omni-flash-1.2", "prompt": "双份输出1",
             "parameters": {"durationSeconds": 15, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "native"}, "outputCount": 2},
            {"itemId": "x2b", "channel": "flow_video", "modelId": "omni-flash-1.2", "prompt": "双份输出2",
             "parameters": {"durationSeconds": 15, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "native"}, "outputCount": 2},
        ]
        st, _, raw = uds_request(self.socket_path, "POST", "/quotes/batch", {"items": mixed_items})
        self.assertEqual(st, 200)
        body = json.loads(raw)
        self.assertEqual(len(body["quotes"]), len(mixed_items))
        self.assertEqual([q["itemId"] for q in body["quotes"]], [i["itemId"] for i in mixed_items])
        # 15 项中仅 a2 共享 a1，因此应执行 14 次 driver.quote，sharedHits = 1。
        self.assertEqual(len(self.driver.quote_calls), 14)
        self.assertEqual(body["diagnostics"]["driverCalls"], 14)
        self.assertEqual(body["diagnostics"]["sharedHits"], 1)
        self.assertEqual(len({q["quoteId"] for q in body["quotes"]}), len(mixed_items))

        # 2) 若页面实测对 x1 请求返回非 x1（例如 output_count=2），绝不将结果共享给同规格后续项。
        self.driver.quote_calls.clear()
        self.driver.quote_handler = lambda req: api.UiQuoteResult(
            channel=req.channel,
            credits=120,
            unit=contract.VIDEO_CREDIT_UNIT,
            output_count=2,
            parameters={**req.parameters, "outputCount": 2},
            observed_balance=1000,
            expires_at="2026-12-03T18:00:00Z",
        )
        two_same = [
            {"itemId": "nx1", "channel": "flow_video", "modelId": "omni-flash-1.2", "prompt": "页面返回双份1",
             "parameters": {"durationSeconds": 15, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "native"}, "outputCount": 1},
            {"itemId": "nx2", "channel": "flow_video", "modelId": "omni-flash-1.2", "prompt": "页面返回双份2",
             "parameters": {"durationSeconds": 15, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "native"}, "outputCount": 1},
        ]
        st_nx, _, raw_nx = uds_request(self.socket_path, "POST", "/quotes/batch", {"items": two_same})
        self.assertEqual(st_nx, 200)
        self.assertEqual(len(self.driver.quote_calls), 2, "页面实测非 x1 时不得共享复用")
        self.assertEqual(json.loads(raw_nx)["diagnostics"]["sharedHits"], 0)
        self.driver.quote_handler = None

    def test_quote_batch_prevalidation_error_propagation_and_sanitized_error_diagnostics(self) -> None:
        """Malformed batch payloads fail before touching driver; driver/business errors are never swallowed and never leak prompts."""
        self.driver.quote_handler = None
        self.driver.quote_calls.clear()
        valid_item = {
            "itemId": "ok-1",
            "channel": "flow_video",
            "modelId": "omni-flash-1.2",
            "prompt": "合法第1镜",
            "parameters": {"durationSeconds": 15, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "native"},
            "outputCount": 1,
        }
        # 1) 畸形与前置校验失败：0 次 driver.quote
        bad_payloads: list[tuple[dict[str, Any], int, str]] = [
            ({}, 400, "INVALID_INPUT"),
            ({"items": []}, 400, "INVALID_INPUT"),
            ({"items": [valid_item], "extra": 1}, 400, "INVALID_INPUT"),
            ({"items": [{**valid_item, "itemId": "bad id!"}]}, 400, "INVALID_INPUT"),
            ({"items": [valid_item, {**valid_item, "prompt": "重复 itemId"}]}, 400, "INVALID_INPUT"),
            ({"items": [valid_item, {**valid_item, "itemId": "bad-2", "images": []}]}, 400, "INVALID_INPUT"),
            ({"items": [valid_item, {**valid_item, "itemId": "bad-dur", "parameters": {**valid_item["parameters"], "durationSeconds": 12}}]}, 422, "CAPABILITY_UNAVAILABLE"),
        ]
        for payload, expected_status, expected_code in bad_payloads:
            st, _, raw = uds_request(self.socket_path, "POST", "/quotes/batch", payload)
            self.assertEqual(st, expected_status)
            self.assertEqual(json.loads(raw)["code"], expected_code)
        self.assertEqual(len(self.driver.quote_calls), 0, "任一项前置校验失败都不应触发网页读价")

        # 2) 驱动业务错与未知异常不吞错，且 stderr 诊断绝不泄漏 prompt 或异常原文。
        secret_prompt = "BATCH_ERR_SECRET_PROMPT_XYZ"
        self.driver.quote_handler = lambda _req: (_ for _ in ()).throw(
            api.UiDriverError("QUOTE_UNAVAILABLE", not_submitted=True)
        )
        err_buf = io.StringIO()
        with mock.patch.object(sys, "stderr", err_buf):
            st_u, _, raw_u = uds_request(
                self.socket_path,
                "POST",
                "/quotes/batch",
                {
                    "items": [
                        {**valid_item, "itemId": "e-1", "prompt": f"{secret_prompt}-1"},
                        {**valid_item, "itemId": "e-2", "prompt": f"{secret_prompt}-2"},
                    ]
                },
            )
        self.assertEqual(st_u, 422)
        self.assertEqual(json.loads(raw_u)["code"], "QUOTE_UNAVAILABLE")
        self.assertIn("quote_batch status=error code=QUOTE_UNAVAILABLE", err_buf.getvalue())
        self.assertNotIn(secret_prompt, err_buf.getvalue())
        self.assertNotIn(secret_prompt, raw_u.decode("utf-8"))

        self.driver.quote_handler = lambda _req: (_ for _ in ()).throw(
            RuntimeError("RAW_CRASH_SECRET_TOKEN_123")
        )
        err_buf2 = io.StringIO()
        with mock.patch.object(sys, "stderr", err_buf2):
            st_boom, _, raw_boom = uds_request(
                self.socket_path,
                "POST",
                "/quotes/batch",
                {
                    "items": [
                        {**valid_item, "itemId": "b-1", "prompt": f"{secret_prompt}-3"},
                        {**valid_item, "itemId": "b-2", "prompt": f"{secret_prompt}-4"},
                    ]
                },
            )
        self.assertEqual(st_boom, 503)
        self.assertEqual(json.loads(raw_boom)["code"], "BROWSER_UNAVAILABLE")
        self.assertIn("context=handle_quote_batch", err_buf2.getvalue())
        self.assertNotIn("RAW_CRASH_SECRET_TOKEN_123", err_buf2.getvalue())
        self.assertNotIn(secret_prompt, err_buf2.getvalue())
        self.driver.quote_handler = None

    def test_flow_video_stage_fresh_signal_propagation_and_invalidation_gates(self) -> None:
        """flowVideoStage propagates ONLY on fresh submit/query video submitted observations with same taskId and zero error/conflict; never persists stale stage."""
        def staged_result(base: api.UiTaskResult, stage: Any) -> api.UiTaskResult:
            return api.UiTaskResult(**{**base.__dict__, "flow_video_stage": stage})

        def quote_video(prompt: str) -> dict[str, Any]:
            st, _, raw = uds_request(
                self.socket_path,
                "POST",
                "/quote",
                {
                    "channel": "flow_video",
                    "modelId": "omni-flash-1.2",
                    "prompt": prompt,
                    "parameters": {"durationSeconds": 15, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "native"},
                    "outputCount": 1,
                },
            )
            self.assertEqual(st, 200)
            return json.loads(raw)

        # 1) 新 submit 返回 generating_bound；账本绝不持久化 flowVideoStage。
        q1 = quote_video("阶段信号测试镜1")
        self.driver.submit_handler = lambda _req: staged_result(
            api.UiTaskResult(state="submitted", task_id="card-stage-1", credits_quoted=20, not_submitted=False),
            "generating_bound",
        )
        st_sub, _, raw_sub = uds_request(
            self.socket_path,
            "POST",
            "/tasks",
            {
                "attemptId": "att-stage-1",
                "channel": "flow_video",
                "modelId": "omni-flash-1.2",
                "prompt": "阶段信号测试镜1",
                "parameters": q1["parameters"],
                "outputCount": 1,
                "quoteId": q1["quoteId"],
                "maxCredits": 20,
                "unit": contract.VIDEO_CREDIT_UNIT,
            },
        )
        self.assertEqual(st_sub, 202)
        sub_body = json.loads(raw_sub)
        self.assertEqual(sub_body["state"], "submitted")
        self.assertEqual(sub_body["taskId"], "card-stage-1")
        self.assertEqual(sub_body.get("flowVideoStage"), "generating_bound")
        self.assertNotIn("flowVideoStage", self.ledger.get("att-stage-1")["external_meta"])

        # 2) 新 query 同一 taskId 切换为 download_pending -> 准确透传。
        self.driver.query_handler = lambda _req: staged_result(
            api.UiTaskResult(state="submitted", task_id="card-stage-1", credits_quoted=20, not_submitted=False),
            "download_pending",
        )
        st_q1, _, raw_q1 = uds_request(self.socket_path, "GET", "/tasks/att-stage-1")
        self.assertEqual(st_q1, 200)
        self.assertEqual(json.loads(raw_q1).get("flowVideoStage"), "download_pending")

        # 3) 失效边界矩阵：无信号/老驱动、异常、未知枚举、无 taskId、taskId 冲突、带错误码、queued/unknown、取消路径均不得透传或沿用旧标记。
        invalidation_cases: list[tuple[str, Any]] = [
            ("无信号老驱动", lambda _req: api.UiTaskResult(state="submitted", task_id="card-stage-1", not_submitted=False)),
            ("未知枚举", lambda _req: staged_result(api.UiTaskResult(state="submitted", task_id="card-stage-1", not_submitted=False), "rendering_hd")),
            ("空字符串", lambda _req: staged_result(api.UiTaskResult(state="submitted", task_id="card-stage-1", not_submitted=False), "")),
            ("本次无taskId", lambda _req: staged_result(api.UiTaskResult(state="submitted", task_id=None, not_submitted=False), "generating_bound")),
            ("有错误码", lambda _req: staged_result(api.UiTaskResult(state="submitted", task_id="card-stage-1", code="RATE_LIMITED", not_submitted=False), "generating_bound")),
            ("非submitted_queued", lambda _req: staged_result(api.UiTaskResult(state="queued", task_id="card-stage-1", not_submitted=False), "generating_bound")),
            ("非submitted_unknown", lambda _req: staged_result(api.UiTaskResult(state="unknown", task_id="card-stage-1", not_submitted=False), "download_pending")),
            ("驱动抛错", lambda _req: (_ for _ in ()).throw(api.UiDriverError("RATE_LIMITED"))),
        ]
        for label, handler in invalidation_cases:
            with self.subTest(case=label):
                self.driver.query_handler = handler
                st_inv, _, raw_inv = uds_request(self.socket_path, "GET", "/tasks/att-stage-1")
                self.assertEqual(st_inv, 200)
                self.assertNotIn("flowVideoStage", json.loads(raw_inv), f"{label} 不应透传或沿用 flowVideoStage")

        # 4) taskId 冲突（原 card-stage-1，新观测 card-OTHER）不得透传 flowVideoStage。
        self.driver.query_handler = lambda _req: staged_result(
            api.UiTaskResult(state="submitted", task_id="card-OTHER", not_submitted=False),
            "generating_bound",
        )
        st_conf, _, raw_conf = uds_request(self.socket_path, "GET", "/tasks/att-stage-1")
        self.assertEqual(st_conf, 200)
        self.assertNotIn("flowVideoStage", json.loads(raw_conf))

        # 5) 取消路径即使驱动返回 submitted + generating_bound，也绝不透传 flowVideoStage。
        self.driver.cancel_handler = lambda _req: staged_result(
            api.UiTaskResult(state="submitted", task_id="card-OTHER", not_submitted=False),
            "generating_bound",
        )
        st_can, _, raw_can = uds_request(self.socket_path, "POST", "/tasks/att-stage-1/cancel", {})
        self.assertEqual(st_can, 200)
        self.assertNotIn("flowVideoStage", json.loads(raw_can))

        # 6) 终态 succeeded 及终态缓存重查均不得带 flowVideoStage。
        def finish_video(req: api.UiQueryRequest) -> Any:
            dest = req.output_dir / "done.mp4"
            shutil.copy2(self.video_file, dest)
            return staged_result(
                api.UiTaskResult(state="succeeded", task_id="card-OTHER", media_path=dest, credits_quoted=20),
                "download_pending",
            )

        self.driver.query_handler = finish_video
        st_done, _, raw_done = uds_request(self.socket_path, "GET", "/tasks/att-stage-1")
        self.assertEqual(st_done, 200)
        done_body = json.loads(raw_done)
        self.assertEqual(done_body["state"], "succeeded")
        self.assertNotIn("flowVideoStage", done_body)
        st_cached, _, raw_cached = uds_request(self.socket_path, "GET", "/tasks/att-stage-1")
        self.assertEqual(st_cached, 200)
        self.assertNotIn("flowVideoStage", json.loads(raw_cached))

        # 7) 非 flow_video（flow_music）即使驱动塞了 flow_video_stage 也绝不透传。
        st_qm, _, raw_qm = uds_request(
            self.socket_path,
            "POST",
            "/quote",
            {
                "channel": "flow_music",
                "modelId": "flow-lyria",
                "prompt": "音乐不透传视频阶段",
                "parameters": {"format": "wav", "durationSeconds": 30},
                "outputCount": 1,
            },
        )
        self.assertEqual(st_qm, 200)
        qm = json.loads(raw_qm)
        self.driver.submit_handler = lambda _req: staged_result(
            api.UiTaskResult(state="submitted", task_id="song-1", credits_quoted=10, not_submitted=False),
            "generating_bound",
        )
        st_m, _, raw_m = uds_request(
            self.socket_path,
            "POST",
            "/tasks",
            {
                "attemptId": "att-stage-music-1",
                "channel": "flow_music",
                "modelId": "flow-lyria",
                "prompt": "音乐不透传视频阶段",
                "parameters": qm["parameters"],
                "outputCount": 1,
                "quoteId": qm["quoteId"],
                "maxCredits": 10,
                "unit": contract.MUSIC_CREDIT_UNIT,
            },
        )
        self.assertEqual(st_m, 202)
        self.assertNotIn("flowVideoStage", json.loads(raw_m))

        self.driver.submit_handler = None
        self.driver.query_handler = None
        self.driver.cancel_handler = None

    def test_in_flight_balance_overlap_marks_both_sides_without_truncation_survives_restart_and_preserves_single_task(self) -> None:
        """Same-pool active overlap marks both sides without LIMIT truncation, preserves raw observations while suppressing delta, survives restart, and never lets legacy unknown or independent Flow Music pollute other pools."""
        def quote_video(prompt: str, *, balance: int = 1000) -> dict[str, Any]:
            self.driver.quote_handler = lambda req: api.UiQuoteResult(
                channel=req.channel,
                credits=60,
                unit=contract.VIDEO_CREDIT_UNIT,
                output_count=1,
                parameters={**req.parameters, "outputCount": 1},
                observed_balance=balance,
                expires_at="2026-12-03T18:00:00Z",
            )
            st, _, raw = uds_request(
                self.socket_path,
                "POST",
                "/quote",
                {
                    "channel": "flow_video",
                    "modelId": "omni-flash-1.2",
                    "prompt": prompt,
                    "parameters": {"durationSeconds": 15, "aspectRatio": "16:9", "resolution": "720p", "audioMode": "native", "hdMaxCredits": 5},
                    "outputCount": 1,
                },
            )
            self.assertEqual(st, 200)
            return json.loads(raw)

        # 0) 反例 A：模拟生产账本 2026-12-03 遗留的旧版无标记长期 flow_video unknown 单。
        # 启动/重开绝不回写该历史单，且它不重置不重发、绝不污染后续新视频单或音乐单（不依赖年龄解锁）。
        legacy_unknown_id = "att-legacy-2026-12-03-unknown"
        self.ledger.create_or_get(
            task_id=legacy_unknown_id,
            kind="flow_video",
            idempotency_key=f"flow-attempt:{legacy_unknown_id}",
            request={"attemptId": legacy_unknown_id, "modelId": "omni-flash-1.2", "parameters": {}},
            external_meta={"unit": contract.VIDEO_CREDIT_UNIT, "creditsQuoted": 24, "observedBalanceBefore": 25050},
        )
        self.ledger.update(legacy_unknown_id, status="unknown", external_id="tile-legacy-20261203")
        with sqlite3.connect(self.state_dir / "tasks.db") as conn:
            conn.execute(
                "UPDATE external_tasks SET created_at = ?, updated_at = ? WHERE task_id = ?",
                ("2026-12-03T08:00:00Z", "2026-12-03T08:05:00Z", legacy_unknown_id),
            )
            conn.commit()
            legacy_snapshot_before = conn.execute(
                "SELECT status, external_meta_json, updated_at FROM external_tasks WHERE task_id = ?",
                (legacy_unknown_id,),
            ).fetchone()

        # 构造新服务实例模拟重启：不得回写历史 unknown 单。
        api.FlowBrowserApiService(
            ledger=TaskLedger(self.state_dir / "tasks.db"),
            driver=FakeUiDriver(self.video_file, self.wav_file),
            media_root=self.media_root,
        )
        with sqlite3.connect(self.state_dir / "tasks.db") as conn:
            legacy_snapshot_after_boot = conn.execute(
                "SELECT status, external_meta_json, updated_at FROM external_tasks WHERE task_id = ?",
                (legacy_unknown_id,),
            ).fetchone()
        self.assertEqual(legacy_snapshot_after_boot, legacy_snapshot_before, "启动时不得回写无关历史 unknown 单")

        # 1) 非重叠单笔基线（存在旧版长期 unknown 时仍不受污染）：完整保留余额快照、余额差与独立报价。
        q_solo = quote_video("非重叠单笔1", balance=1000)
        def solo_submit(req: api.UiSubmitRequest) -> api.UiTaskResult:
            dest = req.output_dir / "solo.mp4"
            shutil.copy2(self.video_file, dest)
            return api.UiTaskResult(
                state="succeeded",
                task_id="card-solo-1",
                credits_quoted=60,
                observed_balance_before=1000,
                download_balance_before=940,
                observed_balance_after=935,
                download_option="1080p_credits",
                media_path=dest,
            )

        self.driver.submit_handler = solo_submit
        st_solo, _, raw_solo = uds_request(
            self.socket_path,
            "POST",
            "/tasks",
            {
                "attemptId": "att-solo-before",
                "channel": "flow_video",
                "modelId": "omni-flash-1.2",
                "prompt": "非重叠单笔1",
                "parameters": q_solo["parameters"],
                "outputCount": 1,
                "quoteId": q_solo["quoteId"],
                "maxCredits": 60,
                "unit": contract.VIDEO_CREDIT_UNIT,
            },
        )
        self.assertEqual(st_solo, 200)
        solo_body = json.loads(raw_solo)
        self.assertNotIn("balanceOverlap", solo_body, "旧版长期 unknown 绝不能污染新单")
        self.assertEqual(solo_body["creditsQuoted"], 60)
        self.assertEqual(solo_body["observedBalanceBefore"], 1000)
        self.assertEqual(solo_body["downloadBalanceBefore"], 940)
        self.assertEqual(solo_body["observedBalanceAfter"], 935)
        self.assertEqual(solo_body["observedBalanceDelta"], -65)
        self.assertEqual(solo_body["downloadOption"], "1080p_credits")

        # 2) 反例 B：独立 Flow Music 与在途 Flow Video 并行 -> 不同积分池互不污染！
        q_a = quote_video("交叠前一单A", balance=2000)
        self.driver.submit_handler = lambda _req: api.UiTaskResult(
            state="submitted",
            task_id="card-ov-a",
            credits_quoted=60,
            observed_balance_before=2000,
            observed_balance_delta=-60,
            not_submitted=False,
            flow_video_stage="generating_bound",
        )
        st_a, _, raw_a = uds_request(
            self.socket_path,
            "POST",
            "/tasks",
            {
                "attemptId": "att-ov-a",
                "channel": "flow_video",
                "modelId": "omni-flash-1.2",
                "prompt": "交叠前一单A",
                "parameters": q_a["parameters"],
                "outputCount": 1,
                "quoteId": q_a["quoteId"],
                "maxCredits": 60,
                "unit": contract.VIDEO_CREDIT_UNIT,
            },
        )
        self.assertEqual(st_a, 202)
        a_sub = json.loads(raw_a)
        self.assertNotIn("balanceOverlap", a_sub)
        self.assertEqual(a_sub.get("flowVideoStage"), "generating_bound")

        # 在 flow_video 镜 A 在途（submitted）期间提交并完成一首 flow_music：独立余额池，双方都不得打标 balanceOverlap！
        self.driver.quote_handler = None
        st_qm, _, raw_qm = uds_request(
            self.socket_path,
            "POST",
            "/quote",
            {
                "channel": "flow_music",
                "modelId": "flow-lyria",
                "prompt": "并行独立音乐",
                "parameters": {"format": "wav", "durationSeconds": 30},
                "outputCount": 1,
            },
        )
        self.assertEqual(st_qm, 200)
        qm = json.loads(raw_qm)
        self.driver.submit_handler = lambda req: api.UiTaskResult(
            state="succeeded",
            task_id="song-parallel-1",
            credits_quoted=10,
            observed_balance_before=600,
            observed_balance_after=590,
            media_path=shutil.copy2(self.wav_file, req.output_dir / "parallel.wav"),
        )
        st_m, _, raw_m = uds_request(
            self.socket_path,
            "POST",
            "/tasks",
            {
                "attemptId": "att-music-parallel",
                "channel": "flow_music",
                "modelId": "flow-lyria",
                "prompt": "并行独立音乐",
                "parameters": qm["parameters"],
                "outputCount": 1,
                "quoteId": qm["quoteId"],
                "maxCredits": 10,
                "unit": contract.MUSIC_CREDIT_UNIT,
            },
        )
        self.assertEqual(st_m, 200)
        m_body = json.loads(raw_m)
        self.assertNotIn("balanceOverlap", m_body, "独立 Flow Music 不得被在途 Flow Video 污染")
        self.assertEqual(m_body["observedBalanceBefore"], 600)
        self.assertEqual(m_body["observedBalanceAfter"], 590)
        self.assertEqual(m_body["observedBalanceDelta"], -10)
        self.assertNotIn("balanceOverlap", self.ledger.get("att-ov-a")["external_meta"], "独立 Music 并行不得反标 Video 交叠")

        # 3) 超出 LIMIT 20 截断检验 + 同池真实交叠中转 unknown 并崩溃重开：
        # 写入 25 条更新的终态记录，确保若错误使用 list_tasks(limit=20) 会漏掉 att-ov-a！
        for idx in range(25):
            tid = f"att-filler-term-{idx:02d}"
            self.ledger.create_or_get(
                task_id=tid,
                kind="flow_video",
                idempotency_key=f"flow-attempt:{tid}",
                request={"attemptId": tid, "modelId": "omni-flash-1.2", "parameters": {}},
                external_meta={"unit": contract.VIDEO_CREDIT_UNIT, "creditsQuoted": 60},
            )
            self.ledger.update(tid, status="succeeded", external_id=f"tile-filler-{idx:02d}")

        # 同池提交镜 B 并在 driver.submit 点击中途崩溃转 unknown：
        # 提交前同事务必须已给镜 A（前一单）和镜 B（新单）双方落盘标记 balanceOverlap=True，清除旧差但保留原始观测！
        q_b = quote_video("交叠后一单B", balance=1940)
        self.driver.submit_handler = lambda _req: (_ for _ in ()).throw(RuntimeError("simulated crash during submit"))
        with mock.patch.object(sys, "stderr", io.StringIO()):
            st_b, _, raw_b = uds_request(
                self.socket_path,
                "POST",
                "/tasks",
                {
                    "attemptId": "att-ov-b",
                    "channel": "flow_video",
                    "modelId": "omni-flash-1.2",
                    "prompt": "交叠后一单B",
                    "parameters": q_b["parameters"],
                    "outputCount": 1,
                    "quoteId": q_b["quoteId"],
                    "maxCredits": 60,
                    "unit": contract.VIDEO_CREDIT_UNIT,
                },
            )
        self.assertEqual(st_b, 202)
        b_crash_body = json.loads(raw_b)
        self.assertEqual(b_crash_body["state"], "unknown")
        self.assertIs(b_crash_body.get("balanceOverlap"), True)
        self.assertEqual(b_crash_body["observedBalanceBefore"], 1940, "不删原始观测快照")
        self.assertNotIn("observedBalanceDelta", b_crash_body)
        self.assertNotIn("creditsSpent", b_crash_body)

        # 交错期间镜 A 也转 unknown 后再模拟容器重启：双方必须保留 balanceOverlap=True，且历史 unknown 单仍纹丝未动！
        self.driver.query_handler = lambda _req: api.UiTaskResult(state="unknown", task_id="card-ov-a", code="MEDIA_UNAVAILABLE")
        st_a_unk, _, raw_a_unk = uds_request(self.socket_path, "GET", "/tasks/att-ov-a")
        self.assertEqual(st_a_unk, 200)
        a_unk_body = json.loads(raw_a_unk)
        self.assertEqual(a_unk_body["state"], "unknown")
        self.assertIs(a_unk_body.get("balanceOverlap"), True)
        self.assertNotIn("observedBalanceDelta", a_unk_body)

        restarted_driver = FakeUiDriver(self.video_file, self.wav_file)
        def finish_overlapped(req: api.UiQueryRequest) -> api.UiTaskResult:
            dest = req.output_dir / f"{req.attempt_id}.mp4"
            shutil.copy2(self.video_file, dest)
            return api.UiTaskResult(
                state="succeeded",
                task_id=req.task_id or f"card-{req.attempt_id}",
                credits_quoted=60,
                credits_spent=125,
                observed_balance_before=2000,
                download_balance_before=1880,
                observed_balance_after=1875,
                observed_balance_delta=-125,
                download_option="1080p_credits",
                media_path=dest,
            )

        restarted_driver.query_handler = finish_overlapped
        restarted_service = api.FlowBrowserApiService(
            ledger=TaskLedger(self.state_dir / "tasks.db"),
            driver=restarted_driver,
            media_root=self.media_root,
            clock=lambda: "2026-12-03T17:55:00Z",
        )
        for aid in ("att-ov-a", "att-ov-b"):
            st_done, done_body = restarted_service.handle_get_task(aid)
            self.assertEqual(st_done, 200)
            self.assertEqual(done_body["state"], "succeeded")
            self.assertIs(done_body.get("balanceOverlap"), True, f"{aid} 重启后必须保持交叠隔离标记")
            self.assertEqual(done_body["creditsQuoted"], 60, f"{aid} 必须保留真实独立报价")
            self.assertEqual(done_body["downloadOption"], "1080p_credits")
            self.assertEqual(done_body["observedBalanceBefore"], 2000, f"{aid} 保留真实原始观测 before")
            self.assertEqual(done_body["downloadBalanceBefore"], 1880, f"{aid} 保留真实原始观测 downloadBefore")
            self.assertEqual(done_body["observedBalanceAfter"], 1875, f"{aid} 保留真实原始观测 after")
            self.assertNotIn("observedBalanceDelta", done_body, f"{aid} 禁止输出被污染的单笔余额差")
            self.assertNotIn("creditsSpent", done_body, f"{aid} 禁止输出推算花费")

        # 确认 2026-12-03 历史 unknown 单全程未被重置、重发或回写。
        with sqlite3.connect(self.state_dir / "tasks.db") as conn:
            legacy_snapshot_final = conn.execute(
                "SELECT status, external_meta_json, updated_at FROM external_tasks WHERE task_id = ?",
                (legacy_unknown_id,),
            ).fetchone()
        self.assertEqual(legacy_snapshot_final, legacy_snapshot_before)

        # 4) 交叠任务全部结清后，即使 2026-12-03 历史 unknown 仍在库中，下一笔非重叠单笔 C 恢复正常余额差观测。
        q_after = quote_video("交叠结束后单笔C", balance=1875)
        self.driver.submit_handler = lambda req: api.UiTaskResult(
            state="succeeded",
            task_id="card-solo-after",
            credits_quoted=60,
            observed_balance_before=1875,
            observed_balance_after=1815,
            media_path=shutil.copy2(self.video_file, req.output_dir / "after.mp4"),
        )
        st_after, _, raw_after = uds_request(
            self.socket_path,
            "POST",
            "/tasks",
            {
                "attemptId": "att-solo-after",
                "channel": "flow_video",
                "modelId": "omni-flash-1.2",
                "prompt": "交叠结束后单笔C",
                "parameters": q_after["parameters"],
                "outputCount": 1,
                "quoteId": q_after["quoteId"],
                "maxCredits": 60,
                "unit": contract.VIDEO_CREDIT_UNIT,
            },
        )
        self.assertEqual(st_after, 200)
        after_body = json.loads(raw_after)
        self.assertNotIn("balanceOverlap", after_body)
        self.assertEqual(after_body["observedBalanceBefore"], 1875)
        self.assertEqual(after_body["observedBalanceAfter"], 1815)
        self.assertEqual(after_body["observedBalanceDelta"], -60)

        self.driver.quote_handler = None
        self.driver.submit_handler = None
        self.driver.query_handler = None


if __name__ == "__main__":
    unittest.main()
