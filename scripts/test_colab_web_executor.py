"""Zero-CU tests for the Frame web Colab scheduler; no real CLI, auth, or network."""
from __future__ import annotations

import importlib.util
import json
import os
import pathlib
import shutil
import signal
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from unittest.mock import Mock, patch

SCRIPT = pathlib.Path(__file__).resolve().parents[1] / ".agents/skills/colab-ltx-video/scripts/colab_ltx.py"
spec = importlib.util.spec_from_file_location("colab_ltx", SCRIPT)
assert spec is not None and spec.loader is not None
colab = importlib.util.module_from_spec(spec)
spec.loader.exec_module(colab)


def completed(stdout: str = "", stderr: str = "", code: int = 0) -> subprocess.CompletedProcess[str]:
    return subprocess.CompletedProcess([], code, stdout, stderr)


def full_weight_report() -> dict:
    revision = colab.DEFAULT_WEB_MODEL_REVISION
    root = colab.DEFAULT_DRIVE_CACHE_ROOT
    return {"is_drive_cache": True, "cache_dir": root, "revision_cache_dir": f"{root}/revisions/{revision}",
            "resolved_revision": revision, "reused_count": 5, "downloaded_count": 0}


class LocalRemoteTransport:
    """Only the transport is synthetic: execute the scheduler's snippets and actual worker in a temp tree."""

    def __init__(self, root: pathlib.Path, *, broken_config: bool = False) -> None:
        self.root = root
        self.broken_config = broken_config
        self.last_exec: list[str] | None = None
        self.env = {"HOME": str(root), "PATH": os.environ["PATH"]}

    def owned_session_info(self, name: str, *, expected_endpoint: str) -> dict[str, str]:
        return {"name": name, "endpoint": expected_endpoint}

    def run(self, args: list[str], **_options: object) -> subprocess.CompletedProcess[str]:
        if args[0] == "upload":
            source, dest = pathlib.Path(args[-2]), self.root / args[-1].lstrip("/")
            if source.suffix == ".json":
                text = "{" if self.broken_config else source.read_text().replace('"/content/', f'"{self.root}/content/')
                if source.name == "daemon_config.json":
                    config = json.loads(text)
                    config["work_root"] = str(self.root / "workspace")
                    text = json.dumps(config)
                dest.write_text(text)
            else:
                shutil.copyfile(source, dest)
            return completed()
        assert args[0] == "exec", args
        self.last_exec = args
        code = pathlib.Path(args[-1]).read_text().replace("'/content", f"'{self.root}/content").replace('"/content', f'"{self.root}/content')
        return subprocess.run([sys.executable, "-I", "-c", code], env=self.env, check=True, capture_output=True, text=True, timeout=30)


class DetachedWorkerContractTest(unittest.TestCase):
    def run_single(self, root: pathlib.Path, *, broken_config: bool) -> tuple[dict, LocalRemoteTransport]:
        transport = LocalRemoteTransport(root, broken_config=broken_config)
        staging = root / "staging"
        staging.mkdir()
        sample = root / "fixture.mp4"
        if broken_config:
            sample.write_bytes(b"only used to exercise corrupt bootstrap config")
        else:
            subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=s=1280x720:r=24:d=5",
                "-f", "lavfi", "-i", "sine=frequency=300:duration=5", "-c:v", "libx264", "-threads", "1", "-c:a", "aac", str(sample)],
                env=transport.env, check=True, timeout=30)
        colab.launch_detached_single_job(transport, session_name="vf-test-local", confirmed_endpoint="fixture-endpoint",
            attempt_id="att-fixture", local_first_frame=sample, mount_drive=False, staging=staging, job_config={
                "task_id": "att-fixture", "remote_job_dir": "/content/jobs/att-fixture",
                "remote_first_frame": "/content/jobs/att-fixture/first.png",
                "cache_dir": str(root / "weights"), "work_root": str(root / "workspace"), "mock_inference_mp4": str(sample),
                "model_revision": colab.DEFAULT_WEB_MODEL_REVISION, "gen_width": 1280, "gen_height": 704,
                "target_width": 1280, "target_height": 720, "duration_sec": 5, "num_frames": 121, "fps": 24,
                "seed": 42, "mute_audio": False, "exact_16_9_crop": True,
            })
        job = root / "content/jobs/att-fixture"
        deadline = time.monotonic() + 45
        while time.monotonic() < deadline:
            status = job / "status.json"
            if status.is_file() and (state := json.loads(status.read_text()))["state"] in {"succeeded", "failed"}:
                return state, transport
            time.sleep(0.1)
        self.fail(f"No terminal worker receipt: {(job / 'worker.log').read_text()}")

    def test_detached_real_worker_uses_published_cli_and_deduplicates_launch(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            root = pathlib.Path(directory)
            receipt, transport = self.run_single(root, broken_config=False)
            self.assertEqual(receipt["state"], "succeeded", receipt)
            output = root / "content/jobs/att-fixture/output.mp4"
            self.assertGreater(output.stat().st_size, 1024)
            self.assertEqual(transport.run(transport.last_exec).stdout.strip(), "already_launched")

    def test_detached_real_worker_exit_becomes_terminal_failure(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            receipt, transport = self.run_single(pathlib.Path(directory), broken_config=True)
            self.assertEqual(receipt["state"], "failed")
            self.assertIn("exited without a terminal receipt", receipt["error"])
            self.assertEqual(transport.run(transport.last_exec).stdout.strip(), "already_launched")


class LocalBatchTransport(colab.ColabCliDriver, LocalRemoteTransport):
    def __init__(self, root: pathlib.Path, ledger):
        colab.ColabCliDriver.__init__(self, colab_bin="fake-colab")
        LocalRemoteTransport.__init__(self, root)
        self.ledger = ledger
        self.sessions = {"?": "unrelated-ep"}
        self.new_count = 0
        self.stops: list[str] = []
        self.reject_drive = False
        self.interrupt_enqueue_once = False
        self.daemon_pid: int | None = None
        self.ownership_at_mount: str | None = None
        self.inbox_hidden_during_upload = False

    def binary_exists(self) -> bool:
        return True

    def run(self, args: list[str], **options: object) -> subprocess.CompletedProcess[str]:
        cmd = args[0]
        if cmd in ("status", "sessions"):
            name = args[-1] if cmd == "status" else None
            return completed("\n".join(f"[{key}] {endpoint} | Hardware: A100" for key, endpoint in self.sessions.items()
                                       if name is None or key == name))
        if cmd == "new":
            self.new_count += 1
            self.sessions[args[2]] = "owned-ep"
            return completed()
        if cmd == "stop":
            self.stops.append(args[2])
            assert self.sessions.pop(args[2]) == "owned-ep"
            return completed()
        if cmd == "usage":
            return completed("Current balance: 7 compute units")
        if cmd == "drivemount" and self.reject_drive:
            self.ownership_at_mount = self.ledger.get("att-batch-1")["external_meta"]["confirmed_endpoint"]
            return completed("[colab] REQUIRED: Google Drive Authorization needed.")
        if cmd == "download":
            source, dest = self.root / args[-2].lstrip("/"), pathlib.Path(args[-1])
            if not source.is_file():
                return completed(code=1)
            shutil.copyfile(source, dest)
            return completed()
        if cmd == "upload" and args[-1].endswith(".json.pending") and self.interrupt_enqueue_once:
            destination = self.root / args[-1].lstrip("/")
            # 模拟官方 transport 对目标文件的非原子流式写入，不替调度器隐藏半写文件。
            data = pathlib.Path(args[-2]).read_text().replace('"/content/', f'"{self.root}/content/')
            destination.write_text(data[:len(data)//2])
            inbox = destination.parent / "inbox"
            self.inbox_hidden_during_upload = not any(inbox.glob("*.json"))
            state = wait_for_json(destination.parent / "daemon_state.json")
            self.daemon_pid = state["pid"]
            os.kill(self.daemon_pid, signal.SIGSTOP)
            destination.write_text(data)
            return completed()
        proc = LocalRemoteTransport.run(self, args, **options)
        if cmd == "exec" and pathlib.Path(args[-1]).name == "enqueue.py" and self.interrupt_enqueue_once:
            self.interrupt_enqueue_once = False
            raise colab.ColabCommandError(args, 124, "", "fixture lost publication acknowledgement", timed_out=True)
        return proc


def wait_for_json(path: pathlib.Path) -> dict:
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        if path.is_file():
            return json.loads(path.read_text())
        time.sleep(0.05)
    raise AssertionError(f"Expected local worker receipt: {path.name}")


class BatchLifecycleTest(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory(prefix="frame-colab-batch-")
        self.addCleanup(tmp.cleanup)
        self.root = pathlib.Path(tmp.name)
        db = self.root / "tasks.db"
        colab.ensure_batch_schema(db)
        self.ledger = colab.TaskLedger(db)
        self.driver = LocalBatchTransport(self.root, self.ledger)
        self.parser = colab.build_parser()
        seam = patch.object(colab, "resolve_web_driver_and_ledger", return_value=(self.root, self.ledger, self.driver))
        self.addCleanup(seam.stop)
        self.resolve = seam.start()
        self.frame = self.root / "first.png"
        subprocess.run(["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-f", "lavfi", "-i", "color=s=128x72",
                        "-frames:v", "1", "-threads", "1", str(self.frame)], check=True, timeout=20, env=self.driver.env)

    def submit(self, *flags: str, shot: int = 1):
        return colab.cmd_submit(self.parser.parse_args(["submit", "--attempt-id", f"att-batch-{shot}", "--run-id", "run-batch",
            "--batch-id", "run-batch", "--batch-total-shots", "2", "--shot-seq", str(shot), "--first-frame", str(self.frame),
            "--prompt", "fixture", "--hf-token", "hf_local_fixture_only", "--mock-remote-mp4", str(self.frame), *flags]))

    def test_batch_binding_persisted_before_drive_denial_and_only_owned_gpu_released(self) -> None:
        self.driver.reject_drive = True
        result = self.submit("--mount-drive")
        self.assertEqual(self.driver.ownership_at_mount, "owned-ep")
        self.assertEqual(result["state"], "failed", result)
        self.assertIn("Drive 尚需用户同意", result["message"])
        self.assertIn("owned-ep", result["providerTaskId"])
        self.assertTrue(result["usage"]["colab"]["runtimeReleased"])
        self.assertEqual(self.driver.stops, ["vf-batch-run-batch"])
        self.assertEqual(self.driver.sessions, {"?": "unrelated-ep"})
        self.assertEqual(self.ledger.get("att-batch-1")["status"], "failed")

    def test_lost_publish_receipt_and_killed_daemon_recover_original_owned_session(self) -> None:
        self.driver.interrupt_enqueue_once = True
        shot = self.parser.parse_args(["query", "--attempt-id", "att-batch-1"])
        daemon = self.root / "content/batch_daemons/run-batch"
        try:
            result = self.submit()
            self.assertTrue(self.driver.inbox_hidden_during_upload)
            self.assertEqual(result["state"], "unknown", result)
            self.assertEqual(self.ledger.get("att-batch-1")["status"], "batch_enqueuing")
            self.assertEqual(self.submit()["state"], "unknown")
            self.assertEqual(colab.cmd_query(shot)["state"], "running")
            original_run = self.driver.run

            def delayed_exit_probe(args, **kwargs):
                if args[0] == "download" and args[-2].endswith("daemon_exit.json"):
                    raise colab.ColabCommandError(args, 124, "", "", timed_out=True)
                if args[0] == "download" and args[-2].endswith("status.json"):
                    pathlib.Path(args[-1]).write_text(json.dumps({"state": "running"}))
                    return completed()
                return original_run(args, **kwargs)

            with patch.object(self.driver, "run", side_effect=delayed_exit_probe):
                self.assertEqual(colab.cmd_query(shot)["state"], "running")
                self.assertEqual(self.driver.stops, [])
        finally:
            if self.driver.daemon_pid is not None:
                os.kill(self.driver.daemon_pid, signal.SIGKILL)
        self.assertEqual(wait_for_json(daemon / "daemon_exit.json")["exit_code"], -signal.SIGKILL)
        self.resolve.return_value = (self.root, colab.TaskLedger(self.ledger.db_path), self.driver)
        after = colab.cmd_query(shot)
        self.assertEqual(after["state"], "failed", after)
        self.assertIn("守护进程已退出", after["message"])
        self.assertTrue(after["usage"]["colab"]["runtimeReleased"])
        self.assertEqual(self.driver.stops, ["vf-batch-run-batch"])
        self.assertEqual(self.driver.sessions, {"?": "unrelated-ep"})
        self.assertIn(self.submit(shot=2)["state"], ("unknown", "failed"))
        self.assertEqual(self.driver.new_count, 1, "重复提交和后续镜都不重分配")

    def test_batch_quality_isolation_and_legacy_schema_migration(self) -> None:
        # 1) 旧版 colab_batches 表（缺质量列）迁移后自动保留历史默认 conv/fp8-cast/auto，并拦截质量变更
        legacy_db = self.root / "legacy_batches.db"
        conn = sqlite3.connect(str(legacy_db))
        try:
            conn.executescript(
                """
                CREATE TABLE colab_batches (
                    batch_id TEXT PRIMARY KEY,
                    session_name TEXT NOT NULL,
                    confirmed_endpoint TEXT,
                    gpu TEXT,
                    daemon_dir TEXT NOT NULL,
                    model_revision TEXT NOT NULL,
                    mount_drive INTEGER NOT NULL DEFAULT 0,
                    cache_dir TEXT NOT NULL,
                    status TEXT NOT NULL,
                    total_shots INTEGER NOT NULL DEFAULT 1,
                    completed_shots INTEGER NOT NULL DEFAULT 0,
                    usage_before_cu REAL,
                    alloc_ms INTEGER NOT NULL DEFAULT 0,
                    created_at TEXT NOT NULL,
                    updated_at TEXT NOT NULL
                );
                """
            )
            conn.execute(
                """
                INSERT INTO colab_batches VALUES (
                    'legacy-batch', 'vf-batch-legacy', 'owned-ep', 'A100', '/content/batch_daemons/legacy-batch',
                    ?, 0, '/content/models/ltx-2.5', 'active', 2, 0, NULL, 10, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'
                )
                """,
                (colab.DEFAULT_WEB_MODEL_REVISION,),
            )
            conn.commit()
        finally:
            conn.close()

        colab.ensure_batch_schema(legacy_db)
        conn = sqlite3.connect(str(legacy_db))
        conn.row_factory = sqlite3.Row
        try:
            migrated = conn.execute("SELECT * FROM colab_batches WHERE batch_id='legacy-batch'").fetchone()
            self.assertEqual((migrated["vae_variant"], migrated["quantization"], migrated["offload"]), ("conv", "fp8-cast", "auto"))
        finally:
            conn.close()

        staging = self.root / "legacy_staging"
        staging.mkdir()
        for bad_kwargs in (
            {"vae_variant": "diff", "quantization": "fp8-cast", "offload": "auto"},
            {"vae_variant": "conv", "quantization": "none", "offload": "auto"},
            {"vae_variant": "conv", "quantization": "fp8-cast", "offload": "cpu"},
        ):
            with self.subTest(legacy_mismatch=bad_kwargs), self.assertRaises(colab.ColabOwnershipError):
                colab.ensure_batch_daemon_and_enqueue(
                    self.driver, legacy_db, batch_id="legacy-batch", total_shots=2, shot_seq=2, attempt_id="att-leg-2",
                    gpu_candidates=["A100"], high_mem=True, mount_drive=False, cache_dir="/content/models/ltx-2.5",
                    model_revision=colab.DEFAULT_WEB_MODEL_REVISION, hf_token="hf_local_fixture_only",
                    local_first_frame=self.frame, job_config={"remote_job_dir": "/content/jobs/att-leg-2"},
                    usage_before_cu=None, staging=staging, on_refusal=Mock(), on_assigned=Mock(), on_enqueuing=Mock(),
                    **bad_kwargs,
                )

        # 2) 新建 diff/none 批次：落库冻结质量参数，后续不同质量镜必须被拒绝且绝不中断/回收首镜实例，同质量镜正常热复用
        daemon = self.root / "content/batch_daemons/run-batch"
        def _stop_daemon() -> None:
            if daemon.is_dir():
                (daemon / "STOP").write_text("stop", encoding="utf-8")
                state_path = daemon / "daemon_state.json"
                if state_path.is_file():
                    pid = json.loads(state_path.read_text()).get("pid")
                    deadline = time.monotonic() + 10
                    while time.monotonic() < deadline and not (daemon / "daemon_exit.json").is_file():
                        time.sleep(0.05)
                    if pid and not (daemon / "daemon_exit.json").is_file():
                        try:
                            os.kill(pid, signal.SIGKILL)
                        except ProcessLookupError:
                            pass
        self.addCleanup(_stop_daemon)

        shot1 = self.submit("--vae-variant", "diff", "--quantization", "none", "--gpu", "H100", "--gpu-fallbacks", "A100", shot=1)
        self.assertEqual(shot1["state"], "running", shot1)
        self.assertEqual(self.driver.new_count, 1)
        wait_for_json(daemon / "daemon_state.json")
        daemon_cfg = json.loads((daemon / "daemon_config.json").read_text(encoding="utf-8"))
        self.assertEqual((daemon_cfg["vae_variant"], daemon_cfg["quantization"], daemon_cfg["offload"]), ("diff", "none", "auto"))

        conn = sqlite3.connect(str(self.ledger.db_path))
        conn.row_factory = sqlite3.Row
        try:
            row = conn.execute("SELECT vae_variant, quantization, offload FROM colab_batches WHERE batch_id='run-batch'").fetchone()
            self.assertEqual((row["vae_variant"], row["quantization"], row["offload"]), ("diff", "none", "auto"))
        finally:
            conn.close()

        for idx, mismatch_flags in enumerate((
            ("--vae-variant", "conv", "--quantization", "fp8-cast"),
            ("--vae-variant", "conv", "--quantization", "none"),
            ("--vae-variant", "diff", "--quantization", "fp8-cast"),
            ("--vae-variant", "diff", "--quantization", "none", "--offload", "cpu"),
        ), start=10):
            with self.subTest(mismatch_flags=mismatch_flags):
                with self.assertRaises(colab.ColabOwnershipError):
                    colab.cmd_submit(self.parser.parse_args([
                        "submit", "--attempt-id", f"att-mismatch-{idx}", "--run-id", "run-batch",
                        "--batch-id", "run-batch", "--batch-total-shots", "2", "--shot-seq", "2",
                        "--first-frame", str(self.frame), "--prompt", "fixture", "--hf-token", "hf_local_fixture_only",
                        "--mock-remote-mp4", str(self.frame), *mismatch_flags,
                    ]))
                # 查询被拒镜头不得误触首镜仍在运行的 batch GPU
                queried = colab.cmd_query(self.parser.parse_args(["query", "--attempt-id", f"att-mismatch-{idx}"]))
                self.assertEqual(queried["state"], "failed")
                self.assertTrue(queried["preSubmitRefusal"])
        self.assertEqual(self.driver.new_count, 1)
        self.assertEqual(self.driver.stops, [])
        self.assertIn("vf-batch-run-batch", self.driver.sessions)

        shot2 = self.submit("--vae-variant", "diff", "--quantization", "none", "--gpu", "H100", "--gpu-fallbacks", "A100", shot=2)
        self.assertEqual(shot2["state"], "running", shot2)
        self.assertTrue(shot2["warmBatchReused"])
        self.assertEqual(self.driver.new_count, 1)


class ColabWebExecutorTest(unittest.TestCase):
    def setUp(self) -> None:
        self.parser = colab.build_parser()
        self.driver = Mock(spec=colab.ColabCliDriver)
        self.driver.local_store_entry.return_value = None

    def submit_args(self, *args: str):
        return self.parser.parse_args(["submit", "--attempt-id", "att-fake", "--first-frame", "ignore.png", "--prompt", "fixture", *args])

    def test_exec_allows_slow_handshake_without_widening_assignment_retries(self) -> None:
        driver = colab.ColabCliDriver(colab_bin="colab")
        with patch.dict(os.environ, {}, clear=True), patch.object(
            colab.subprocess, "run", return_value=subprocess.CompletedProcess([], 0)
        ) as run:
            driver.run(["exec", "-s", "fixture", "print(1)"])
            self.assertEqual(run.call_args.kwargs["env"]["REQUEST_TIMEOUT"], "45")
            driver.run(["new", "-s", "fixture"], extra_env={"COLAB_CLI_ASSIGN_RETRIES":"0"})
            self.assertEqual(run.call_args.kwargs["env"], {"COLAB_CLI_ASSIGN_RETRIES":"0"})

    def test_default_and_explicit_selection(self) -> None:
        default = self.submit_args()
        self.assertEqual(default.model_revision, "69ecadd4932572caf956135d41cbcdbd697aa442")
        self.assertTrue(default.high_mem)
        self.assertEqual(colab.gpu_candidates_for(default, ["A100", "L4"]), ["A100", "L4"])
        self.assertFalse(default.mount_drive)
        explicit = self.submit_args("--gpu", "T4", "--no-high-mem")
        self.assertFalse(explicit.high_mem)
        self.assertEqual(colab.gpu_candidates_for(explicit, ["A100", "L4"]), ["T4"])

    def test_confirmed_refusals_allow_only_the_next_candidate(self) -> None:
        for message, reason in (
            ("[colab] Backend rejected accelerator 'A100'.", "accelerator_rejected"),
            ("[colab] Allocation refused (precondition failed).", "allocation_precondition_failed"),
        ):
            with self.subTest(reason=reason):
                self.driver.reset_mock()
                self.driver.local_store_entry.side_effect = [None, None, {"endpoint": "own-l4", "accelerator": "L4"}]
                self.driver.run.side_effect = [colab.ColabCommandError(["new"], 1, "", message), completed()]
                refusal = Mock()
                self.assertEqual(colab.allocate_owned_session(self.driver, session_name="vf-att-fixture", gpu_candidates=["A100", "L4"], high_mem=True, on_refusal=refusal), ("L4", "own-l4"))
                requests = self.driver.run.call_args_list
                self.assertEqual([call.args[0][4] for call in requests], ["A100", "L4"])
                self.assertIn("--high-mem", requests[0].args[0])
                self.assertNotIn("--high-mem", requests[1].args[0])
                self.assertTrue(all(call.kwargs["extra_env"]["COLAB_CLI_ASSIGN_RETRIES"] == "0" for call in requests))
                refusal.assert_called_once_with("A100", reason)

    def test_uncertain_result_never_tries_another_gpu(self) -> None:
        for error in (
            colab.ColabCommandError(["new"], 124, "", "ReadTimeout", timed_out=True),
            colab.ColabCommandError(["new"], 1, "", "network failed before rejected accelerator"),
            colab.ColabCommandError(["new"], 1, "", "[colab] Backend rejected accelerator 'L4'."),
        ):
            with self.subTest(error=error):
                self.driver.reset_mock()
                self.driver.run.side_effect = error
                self.assertRaises(colab.ColabCommandError, colab.allocate_owned_session, self.driver,
                                  session_name="vf-att-fixture", gpu_candidates=["A100", "L4"], high_mem=True)
                self.driver.run.assert_called_once()

    def test_interrupted_cli_with_own_receipt_recovers_without_another_assignment(self) -> None:
        self.driver.local_store_entry.side_effect = [None, {"endpoint": "own-a100", "accelerator": "A100"}]
        self.driver.run.side_effect = colab.ColabCommandError(["new"], 124, "", "ReadTimeout", timed_out=True)
        self.assertEqual(colab.allocate_owned_session(self.driver, session_name="vf-att-fixture", gpu_candidates=["A100", "L4"], high_mem=True),
                         ("A100", "own-a100"))
        self.driver.run.assert_called_once()

    def test_stop_does_not_accept_anonymous_or_mismatched_endpoint(self) -> None:
        driver = colab.ColabCliDriver(colab_bin="fake-colab")
        driver.run = Mock()
        for name, endpoint in (("?", "my-ep"), ("vf-att-fixture", "other-ep")):
            with self.subTest(name=name, endpoint=endpoint):
                driver.list_sessions = Mock(return_value=[{"name": name, "endpoint": endpoint}])
                self.assertRaises(colab.ColabOwnershipError, driver.stop_owned_session, "vf-att-fixture", "my-ep")
                driver.run.assert_not_called()

    def test_drive_opt_in_preflight_does_not_mount_or_begin_consent(self) -> None:
        self.driver.binary_exists.return_value = True
        self.driver.list_sessions.return_value = []
        self.driver.query_usage_cu.return_value = None
        ready = colab.precheck_colab_ready(self.driver, hf_token="", mount_drive=True)
        self.assertTrue(ready["ready"])
        self.assertEqual(ready["drive_mount"], "not_checked")
        self.assertIsNone(ready["usage_before_cu"])
        self.driver.run.assert_not_called()
        self.assertTrue(colab.web_cache_dir(self.submit_args("--mount-drive")).startswith("/content/drive/MyDrive/"))
        with self.assertRaises(ValueError):
            colab.web_cache_dir(self.submit_args("--mount-drive", "--model-revision", "main"))

    def test_drive_requires_actual_remote_mount_and_never_falls_back(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            staging = pathlib.Path(directory)
            self.driver.run.side_effect = [completed("[colab] REQUIRED: Google Drive Authorization needed.")]
            with self.assertRaisesRegex(colab.ColabDriveMountError, "尚需用户同意"):
                colab.mount_authorized_drive(self.driver, "vf-att-fixture", staging)
            self.driver.run.assert_called_once()
            self.driver.run.side_effect = [completed(), completed()]
            with self.assertRaisesRegex(colab.ColabDriveMountError, "未确认"):
                colab.mount_authorized_drive(self.driver, "vf-att-fixture", staging)
            self.driver.run.side_effect = [completed(), completed("frame_drive_mounted\n")]
            self.assertGreaterEqual(colab.mount_authorized_drive(self.driver, "vf-att-fixture", staging), 0)

    def test_sparse_usage_does_not_invent_cost_or_unobserved_timings(self) -> None:
        task = {"status": "downloaded", "request": {"preset": "720p", "execution": {"gpu_candidates": ["A100", "L4"], "mount_drive": False}},
                "external_meta": {"gpu": "L4", "confirmed_endpoint": "own-l4", "runtime_cleaned": True,
                                  "allocation_refusals": [{"gpu": "A100", "reason": "accelerator_rejected"}],
                                  "remote_meta": {"gpu_name": "NVIDIA L4", "cache_source": "drive_cache",
                                                  "stage_timings_ms": {"inferenceMs": 1800, "encodeTransferMs": 100}}}}
        usage = colab.build_usage_summary(task)
        self.assertEqual(usage["stageTimingsMs"], {"inferenceMs": 1800, "encodeMs": 100})
        self.assertEqual(usage["accelerator"], "NVIDIA L4")
        self.assertEqual(usage["colab"]["assignedGpu"], "L4")
        self.assertNotIn("estimatedExternalAmount", usage)
        self.assertNotIn("observedBalanceDelta", usage)
        self.assertIsNone(colab.parse_observed_cu_balance("Usage rate: 9.2 CU/hr"))
        self.assertEqual(colab.parse_observed_cu_balance("Current balance: 0.0 compute units"), 0)
        self.driver.query_usage_cu.return_value = 19.0
        self.assertEqual(colab.observe_delta_after_stop(self.driver, runtime_cleaned=True, usage_before=18.9), -.1)

    def test_mock_gpu_cannot_pass_as_web_measurement(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            path = pathlib.Path(directory) / "run.json"
            args = self.parser.parse_args(["benchmark-compare", "--evidence", "frame-web",
                                           "--run-json", f"persistent-first={path}"])
            for gpu, mode, cache, accepted in (
                ("Mock GPU", True, "drive_cache", False),
                ("Mock GPU", None, "drive_cache", False),
                ("NVIDIA A100-SXM4-80GB", True, "drive_cache", False),
                ("NVIDIA A100-SXM4-80GB", None, "sample_replay", False),
                ("NVIDIA A100-SXM4-80GB", None, "drive_cache", True),
            ):
                with self.subTest(gpu=gpu, mode=mode, cache=cache):
                    remote = {"gpu_name": gpu, "upstream_code_commit": colab.BENCHMARK_UPSTREAM_COMMIT,
                              "sm_capability": "8.0", "cache_source": cache, "mock_mode": mode,
                              "model_revision": f"Lightricks/LTX-2.5@{colab.DEFAULT_WEB_MODEL_REVISION}",
                              "weight_cache_report": full_weight_report()}
                    task = {"status": "downloaded", "request": {"preset": "720p"}, "external_meta": {
                        "confirmed_endpoint": "owned-test", "runtime_cleaned": True, "drive_mount_ms": 50, "remote_meta": remote,
                        "media_facts": {"width": 1280, "height": 720, "duration_ms": 5042}}}
                    usage = colab.build_usage_summary(task)
                    path.write_text(json.dumps({"state": "succeeded", "colabTiming": {"firstPlayableMs": 290000},
                        "operations": [{"state": "succeeded", "media": {"format": "media"}, "usage": usage}]}))
                    result = colab.cmd_benchmark_compare(args)["runs"][0]
                    self.assertEqual(result["measurements_eligible"], accepted)
                    self.assertEqual(result.get("target_met"), True if accepted else None)


    def test_persistent_first_requires_real_complete_weight_receipt(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            path = pathlib.Path(directory) / "run.json"
            args = self.parser.parse_args(["benchmark-compare", "--evidence", "frame-web", "--run-json", f"persistent-first={path}"])
            for count, report, mounted, eligible in (
                (None, None, True, False),
                (5, {**full_weight_report(), "reused_count": 0, "downloaded_count": 5}, True, False),
                (2, {**full_weight_report(), "reused_count": 3, "downloaded_count": 2}, True, False),
                (None, {**full_weight_report(), "reused_count": 4}, True, False),
                (None, {**full_weight_report(), "revision_cache_dir": "/content/models/revisions/not-owned"}, True, False),
                (None, full_weight_report(), False, False),
                (0, full_weight_report(), True, True),
            ):
                with self.subTest(report=report, mounted=mounted):
                    remote = {"gpu_name": "NVIDIA A100-SXM4-80GB", "upstream_code_commit": colab.BENCHMARK_UPSTREAM_COMMIT,
                              "sm_capability": "8.0", "cache_source": "drive_cache", "weight_cache_report": report,
                              "model_revision": f"Lightricks/LTX-2.5@{colab.DEFAULT_WEB_MODEL_REVISION}"}
                    task = {"status": "downloaded", "request": {"preset": "720p"}, "external_meta": {
                        "confirmed_endpoint": "own-ep", "runtime_cleaned": True, "remote_meta": remote,
                        **({"drive_mount_ms": 10} if mounted else {}),
                        "media_facts": {"width": 1280, "height": 720, "duration_ms": 5042}}}
                    usage = colab.build_usage_summary(task)
                    if count is None:
                        self.assertNotIn("driveWeightCache", usage["colab"])
                    else:
                        self.assertEqual(usage["colab"]["driveWeightCache"]["downloadedFiles"], count)
                        self.assertEqual(usage["cacheSource"], "drive_download" if count else "drive_cache")
                    path.write_text(json.dumps({"state": "succeeded", "colabTiming": {"firstPlayableMs": 290000},
                        "operations": [{"state": "succeeded", "media": {"format": "media"}, "usage": usage}]}))
                    result = colab.cmd_benchmark_compare(args)["runs"][0]
                    self.assertEqual(result["measurements_eligible"], eligible)
                    self.assertEqual(result.get("target_met"), True if eligible else None)

    def test_offline_comparison_does_not_claim_latency_target(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            path = pathlib.Path(directory) / "run.json"
            path.write_text(json.dumps({"state": "succeeded", "operations": [], "colabTiming": {"firstPlayableMs": 1200}}))
            args = self.parser.parse_args(["benchmark-compare", "--run-json", f"persistent-first={path}"])
            result = colab.cmd_benchmark_compare(args)
            self.assertEqual(result["provider_calls"], 0)
            self.assertFalse(result["runs"][0]["measurements_eligible"])
            self.assertNotIn("target_met", result["runs"][0])
            self.assertNotIn("observed_account_balance_deltas_cu", result["runs"][0])

    def test_cli_defaults_preserved_and_h100_to_a100_fallback_preserves_high_mem(self) -> None:
        submit_default = self.submit_args()
        self.assertEqual((submit_default.vae_variant, submit_default.quantization, submit_default.offload), ("conv", "fp8-cast", "auto"))
        run_default = self.parser.parse_args(["run", "--first-frame", "ignore.png", "--prompt", "fixture"])
        self.assertEqual((run_default.vae_variant, run_default.quantization, run_default.offload), ("conv", "fp8-cast", "auto"))
        self.assertFalse(run_default.high_mem)

        web_quality = self.submit_args("--gpu", "H100", "--gpu-fallbacks", "A100", "--vae-variant", "diff", "--quantization", "none")
        self.assertEqual(colab.gpu_candidates_for(web_quality, ["A100", "L4"]), ["H100", "A100"])
        self.assertTrue(web_quality.high_mem)
        self.assertEqual((web_quality.vae_variant, web_quality.quantization, web_quality.model_revision),
                         ("diff", "none", colab.DEFAULT_WEB_MODEL_REVISION))

        # H100 / G4 / L4 为单一高内存机型不传 --high-mem（避免 shape=hm 400 拒卡），明确拒卡后回退 A100 时保留 --high-mem（主机 RAM）
        self.driver.reset_mock()
        self.driver.local_store_entry.side_effect = [None, None, None, {"endpoint": "own-a100", "accelerator": "A100"}]
        self.driver.run.side_effect = [
            colab.ColabCommandError(["new"], 1, "", "[colab] Backend rejected accelerator 'H100'."),
            colab.ColabCommandError(["new"], 1, "", "[colab] Backend rejected accelerator 'G4'."),
            completed(),
        ]
        refusal = Mock()
        self.assertEqual(
            colab.allocate_owned_session(
                self.driver, session_name="vf-att-hq", gpu_candidates=["H100", "G4", "A100", "L4"], high_mem=True, on_refusal=refusal
            ),
            ("A100", "own-a100"),
        )
        requests = self.driver.run.call_args_list
        self.assertEqual([call.args[0][4] for call in requests], ["H100", "G4", "A100"])
        self.assertNotIn("--high-mem", requests[0].args[0])
        self.assertNotIn("--high-mem", requests[1].args[0])
        self.assertIn("--high-mem", requests[2].args[0])
        self.assertEqual(
            [call.args for call in refusal.call_args_list],
            [("H100", "accelerator_rejected"), ("G4", "accelerator_rejected")],
        )

        # H100 与 A100 均明确拒卡 -> 0 CU 抛 ColabAllocationRefused，绝不静默重试其他低档卡
        self.driver.reset_mock()
        self.driver.local_store_entry.side_effect = [None, None, None]
        self.driver.run.side_effect = [
            colab.ColabCommandError(["new"], 1, "", "[colab] Backend rejected accelerator 'H100'."),
            colab.ColabCommandError(["new"], 1, "", "[colab] Allocation refused (precondition failed)."),
        ]
        with self.assertRaises(colab.ColabAllocationRefused):
            colab.allocate_owned_session(self.driver, session_name="vf-att-hq2", gpu_candidates=["H100", "A100"], high_mem=True)
        self.assertEqual([call.args[0][4] for call in self.driver.run.call_args_list], ["H100", "A100"])

        # cmd_run 幂等键：默认质量与历史请求一致，非默认质量独立隔离
        legacy_run_spec = {
            "model": "Lightricks/LTX-2.5-distilled", "model_revision": "main", "backend": "ltx-pipelines",
            "prompt": "p", "first_frame_sha256": "abc", "preset": "720p", "aspect": "16:9",
            "num_frames": 121, "fps": 24.0, "seed": 42, "exact_16_9_crop": True,
        }
        self.assertNotEqual(
            colab.make_idempotency_key("colab_ltx", legacy_run_spec),
            colab.make_idempotency_key("colab_ltx", {**legacy_run_spec, "vae_variant": "diff", "quantization": "none"}),
        )

    def test_usage_colab_maps_verified_remote_worker_telemetry_only(self) -> None:
        base_request = {
            "preset": "720p",
            "vae_variant": "diff",
            "quantization": "none",
            "offload": "auto",
            "execution": {"gpu_candidates": ["H100", "A100"], "high_mem": True, "mount_drive": False, "cache_dir": "/content/models/ltx-2.5"},
        }
        # 1) 真实远端 worker 观测：原样映射 binary GiB（不做 GB->GiB 二次折算）和实际 CLI 质量值，保留 requestedGpu/assignedGpu/accelerator
        for assigned_gpu, gpu_name, sm, vram, ram, vae, quant in (
            ("H100", "NVIDIA H100 80GB HBM3", "9.0", 79.25, 167.0, "diff", "none"),
            ("A100", "NVIDIA A100-SXM4-40GB", "8.0", 39.59, 83.48, "diff", "none"),
            ("A100", "NVIDIA A100-SXM4-40GB", "8.0", 39.59, 83.48, "conv", "fp8-cast"),
            ("H100", "NVIDIA H100 80GB HBM3", "9.0", 79.25, 167.0, "conv", "fp8-scaled-mm"),
        ):
            with self.subTest(assigned_gpu=assigned_gpu, vae=vae, quant=quant):
                task = {
                    "status": "downloaded",
                    "request": base_request,
                    "external_meta": {
                        "gpu": assigned_gpu,
                        "confirmed_endpoint": "owned-ep",
                        "runtime_cleaned": True,
                        "remote_meta": {
                            "gpu_name": gpu_name,
                            "upstream_code_commit": colab.BENCHMARK_UPSTREAM_COMMIT,
                            "sm_capability": sm,
                            "vram_gb": vram,
                            "host_ram_total_gib": ram,
                            "vae_variant": vae,
                            "quantization": quant,
                            "cache_source": "ephemeral_download",
                        },
                    },
                }
                usage = colab.build_usage_summary(task)
                self.assertEqual(usage["accelerator"], gpu_name)
                col = usage["colab"]
                self.assertEqual(col["requestedGpu"], "H100")
                self.assertEqual(col["assignedGpu"], assigned_gpu)
                self.assertEqual(col["measurementSource"], "remote_worker")
                self.assertEqual(col["vaeVariant"], vae)
                self.assertEqual(col["quantization"], quant)
                self.assertEqual(col["vramGiB"], vram)
                self.assertEqual(col["hostRamTotalGiB"], ram)

        # 2) 缺测/零值/布尔/NaN/Inf/非法枚举：绝不从 task["request"] 借值填充
        for bad_remote in (
            {},
            {"vram_gb": 0.0, "host_ram_total_gib": 0.0, "vae_variant": None, "quantization": None},
            {"vram_gb": -1.0, "host_ram_total_gib": True, "vae_variant": "legacy", "quantization": "fp4"},
            {"vram_gb": float("nan"), "host_ram_total_gib": float("inf"), "vae_variant": 123, "quantization": ["none"]},
            {"vram_gb": "79.25", "host_ram_total_gib": False},
        ):
            with self.subTest(bad_remote=bad_remote):
                task = {
                    "status": "downloaded",
                    "request": base_request,
                    "external_meta": {
                        "gpu": "A100",
                        "confirmed_endpoint": "owned-ep",
                        "runtime_cleaned": True,
                        "remote_meta": {
                            "gpu_name": "NVIDIA A100-SXM4-40GB",
                            "upstream_code_commit": colab.BENCHMARK_UPSTREAM_COMMIT,
                            "sm_capability": "8.0",
                            **bad_remote,
                        },
                    },
                }
                usage = colab.build_usage_summary(task)
                col = usage["colab"]
                self.assertEqual(col["requestedGpu"], "H100")
                self.assertEqual(col["assignedGpu"], "A100")
                self.assertEqual(col["measurementSource"], "remote_worker")
                self.assertEqual(usage["accelerator"], "NVIDIA A100-SXM4-40GB")
                for field in ("vaeVariant", "quantization", "vramGiB", "hostRamTotalGiB"):
                    self.assertNotIn(field, col)

        # 3) fixture / mock / sample_replay / 未证实现 / failed remote_meta 绝不输出实测遥测字段
        full_observed = {
            "gpu_name": "NVIDIA H100 80GB HBM3",
            "upstream_code_commit": colab.BENCHMARK_UPSTREAM_COMMIT,
            "sm_capability": "9.0",
            "vram_gb": 79.25,
            "host_ram_total_gib": 167.0,
            "vae_variant": "diff",
            "quantization": "none",
        }
        for label, meta_override, remote_override in (
            ("mock_mode", {}, {"mock_mode": True}),
            ("mock_gpu_name", {}, {"gpu_name": "Mock GPU"}),
            ("sample_replay", {"sample_replay": True}, {}),
            ("wrong_commit", {}, {"upstream_code_commit": "0" * 40}),
            ("missing_sm", {}, {"sm_capability": None}),
            ("failed_remote", {}, {"failed": True}),
        ):
            with self.subTest(non_remote_case=label):
                task = {
                    "status": "downloaded",
                    "request": base_request,
                    "external_meta": {
                        "gpu": "H100",
                        "confirmed_endpoint": "owned-ep",
                        "runtime_cleaned": True,
                        **meta_override,
                        "remote_meta": {**full_observed, **remote_override},
                    },
                }
                col = colab.build_usage_summary(task)["colab"]
                for field in ("vaeVariant", "quantization", "vramGiB", "hostRamTotalGiB"):
                    self.assertNotIn(field, col)

    def test_frozen_request_spec_isolates_quality_and_preserves_legacy_replay(self) -> None:
        with tempfile.TemporaryDirectory(prefix="frame-colab-freeze-") as directory:
            root = pathlib.Path(directory)
            db = root / "tasks.db"
            colab.ensure_batch_schema(db)
            ledger = colab.TaskLedger(db)
            frame = root / "first.png"
            frame.write_bytes(b"\x89PNG\r\n\x1a\n")
            sample = root / "sample.mp4"
            sample.write_bytes(b"ftypmp42")
            fake_facts = {"sha256": "deadbeef", "width": 1280, "height": 720, "duration_ms": 5000}

            with patch.object(colab, "resolve_web_driver_and_ledger", return_value=(root, ledger, self.driver)), \
                 patch.object(colab, "verify_media_file", return_value=fake_facts):
                base = ["submit", "--attempt-id", "att-freeze-1", "--first-frame", str(frame), "--prompt", "fixture",
                        "--replay-sample-mp4", str(sample)]
                first = colab.cmd_submit(self.parser.parse_args([*base, "--vae-variant", "diff", "--quantization", "none", "--offload", "cpu"]))
                self.assertEqual(first["state"], "running")
                saved = ledger.get("att-freeze-1")
                self.assertEqual(
                    (saved["request"]["vae_variant"], saved["request"]["quantization"], saved["request"]["offload"]),
                    ("diff", "none", "cpu"),
                )
                # 同参数重放成功，变更任一质量参数立刻报 ColabOwnershipError
                replayed = colab.cmd_submit(self.parser.parse_args([*base, "--vae-variant", "diff", "--quantization", "none", "--offload", "cpu"]))
                self.assertEqual(replayed["state"], "succeeded")
                for mutated in (
                    ("--vae-variant", "conv", "--quantization", "none", "--offload", "cpu"),
                    ("--vae-variant", "diff", "--quantization", "fp8-cast", "--offload", "cpu"),
                    ("--vae-variant", "diff", "--quantization", "none", "--offload", "auto"),
                ):
                    with self.subTest(mutated=mutated), self.assertRaises(colab.ColabOwnershipError):
                        colab.cmd_submit(self.parser.parse_args([*base, *mutated]))

                # 预升级旧账本行（request_json 缺 vae_variant/quantization/offload）：历史默认可重放，切 diff/none 必拒
                legacy_out = root / "outputs" / "colab-ltx" / "att-legacy-replay.mp4"
                legacy_out.parent.mkdir(parents=True, exist_ok=True)
                shutil.copyfile(sample, legacy_out)
                legacy_req = {
                    "attempt_id": "att-legacy-replay",
                    "request_identity": "att-legacy-replay",
                    "run_id": None,
                    "batch_id": None,
                    "batch_total_shots": 1,
                    "shot_seq": 1,
                    "model": "Lightricks/LTX-2.5-distilled",
                    "model_revision": colab.DEFAULT_WEB_MODEL_REVISION,
                    "prompt": "fixture",
                    "first_frame_sha256": colab.sha256_file(frame),
                    "preset": "720p",
                    "aspect": "16:9",
                    "duration_sec": 5.0,
                    "num_frames": 121,
                    "fps": 24.0,
                    "seed": 42,
                    "mute_audio": False,
                    "execution": {"gpu_candidates": ["A100", "L4"], "high_mem": True,
                                  "mount_drive": False, "cache_dir": "/content/models/ltx-2.5"},
                }
                ledger.create_or_get(
                    task_id="att-legacy-replay",
                    kind="colab_ltx_web",
                    idempotency_key="att-legacy-replay",
                    request=legacy_req,
                    external_meta={"session_name": "sample-replay", "confirmed_endpoint": "zero-cu-sample", "sample_replay": True},
                )
                ledger.update("att-legacy-replay", status="downloaded", local_file=legacy_out)
                legacy_base = ["submit", "--attempt-id", "att-legacy-replay", "--first-frame", str(frame), "--prompt", "fixture"]
                self.assertEqual(colab.cmd_submit(self.parser.parse_args(legacy_base))["state"], "succeeded")
                for mutated in (("--vae-variant", "diff"), ("--quantization", "none"), ("--offload", "cpu")):
                    with self.subTest(legacy_mutated=mutated), self.assertRaises(colab.ColabOwnershipError):
                        colab.cmd_submit(self.parser.parse_args([*legacy_base, *mutated]))

    def test_concurrent_legacy_batch_migration_and_read_fast_path(self) -> None:
        with tempfile.TemporaryDirectory(prefix="frame-colab-mig-") as directory:
            legacy_db = pathlib.Path(directory) / "concurrent_legacy.db"
            conn = sqlite3.connect(str(legacy_db))
            try:
                conn.executescript(
                    """
                    CREATE TABLE colab_batches (
                        batch_id TEXT PRIMARY KEY,
                        session_name TEXT NOT NULL,
                        confirmed_endpoint TEXT,
                        gpu TEXT,
                        daemon_dir TEXT NOT NULL,
                        model_revision TEXT NOT NULL,
                        mount_drive INTEGER NOT NULL DEFAULT 0,
                        cache_dir TEXT NOT NULL,
                        status TEXT NOT NULL,
                        total_shots INTEGER NOT NULL DEFAULT 1,
                        completed_shots INTEGER NOT NULL DEFAULT 0,
                        usage_before_cu REAL,
                        alloc_ms INTEGER NOT NULL DEFAULT 0,
                        created_at TEXT NOT NULL,
                        updated_at TEXT NOT NULL
                    );
                    """
                )
                conn.execute(
                    """
                    INSERT INTO colab_batches VALUES (
                        'legacy-race-batch', 'vf-batch-race', 'owned-ep', 'A100', '/content/batch_daemons/legacy-race-batch',
                        ?, 0, '/content/models/ltx-2.5', 'active', 2, 0, NULL, 10, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'
                    )
                    """,
                    (colab.DEFAULT_WEB_MODEL_REVISION,),
                )
                conn.commit()
            finally:
                conn.close()

            # 预置另一条外部任务记录，验证并发迁移不得破坏无关提交状态
            other_ledger = colab.TaskLedger(legacy_db)
            other_ledger.create_or_get(
                task_id="other-submit-keep",
                kind="colab_ltx_web",
                idempotency_key="other-submit-keep",
                request={"attempt_id": "other-submit-keep"},
                external_meta={"confirmed_endpoint": "ep-other"},
            )
            other_ledger.update("other-submit-keep", status="submitted")

            # 复现双并发首次提交停在读取旧列之后、同时进入迁移写锁的竞态
            real_connect = sqlite3.connect
            barrier = threading.Barrier(2)

            def connect_with_barrier(*args: object, **kwargs: object) -> sqlite3.Connection:
                c = real_connect(*args, **kwargs)
                synced = False

                def on_sql(sql: str) -> None:
                    nonlocal synced
                    if not synced and "BEGIN IMMEDIATE" in sql:
                        synced = True
                        barrier.wait(timeout=10.0)

                c.set_trace_callback(on_sql)
                return c

            errors: list[BaseException] = []

            def worker() -> None:
                try:
                    colab.ensure_batch_schema(legacy_db)
                except BaseException as exc:  # noqa: BLE001
                    errors.append(exc)

            with patch.object(colab.sqlite3, "connect", side_effect=connect_with_barrier):
                threads = [threading.Thread(target=worker), threading.Thread(target=worker)]
                for t in threads:
                    t.start()
                for t in threads:
                    t.join(timeout=15.0)
                    self.assertFalse(t.is_alive())

            self.assertEqual(errors, [])
            # 幂等复查、老行值与另一提交状态均保持完整
            colab.ensure_batch_schema(legacy_db)
            conn = sqlite3.connect(str(legacy_db))
            conn.row_factory = sqlite3.Row
            try:
                row = conn.execute("SELECT * FROM colab_batches WHERE batch_id='legacy-race-batch'").fetchone()
                self.assertEqual((row["vae_variant"], row["quantization"], row["offload"], row["status"]), ("conv", "fp8-cast", "auto", "active"))
            finally:
                conn.close()
            other_after = colab.TaskLedger(legacy_db).get("other-submit-keep")
            self.assertEqual(other_after["status"], "submitted")
            self.assertEqual(other_after["external_meta"]["confirmed_endpoint"], "ep-other")

            # 已迁移库走只读快路径：另一连接持有 BEGIN IMMEDIATE 写锁时也不阻塞、不发 BEGIN IMMEDIATE
            executed_sql: list[str] = []

            def connect_with_trace(*args: object, **kwargs: object) -> sqlite3.Connection:
                c = real_connect(*args, **kwargs)
                c.set_trace_callback(executed_sql.append)
                return c

            with colab.closing(sqlite3.connect(str(legacy_db), timeout=5.0, isolation_level=None)) as writer:
                with writer:
                    writer.execute("BEGIN IMMEDIATE")
                    writer.execute(
                        """
                        INSERT INTO colab_batches(
                            batch_id, session_name, confirmed_endpoint, gpu, daemon_dir,
                            model_revision, mount_drive, cache_dir, vae_variant, quantization, offload,
                            status, total_shots, completed_shots, usage_before_cu, alloc_ms, created_at, updated_at
                        ) VALUES ('writer-batch', 'vf-batch-w', 'ep-w', 'H100', '/content/batch_daemons/writer-batch',
                                  ?, 0, '/content/models/ltx-2.5', 'diff', 'none', 'auto',
                                  'active', 2, 0, NULL, 5, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')
                        """,
                        (colab.DEFAULT_WEB_MODEL_REVISION,),
                    )
                    with patch.object(colab.sqlite3, "connect", side_effect=connect_with_trace):
                        colab.ensure_batch_schema(legacy_db)

            self.assertFalse(any("BEGIN IMMEDIATE" in sql for sql in executed_sql))
            self.assertFalse(any("ALTER TABLE" in sql for sql in executed_sql))
            conn = sqlite3.connect(str(legacy_db))
            try:
                self.assertEqual(conn.execute("SELECT COUNT(*) FROM colab_batches WHERE batch_id='writer-batch'").fetchone()[0], 1)
            finally:
                conn.close()

    def test_cmd_run_explicit_task_id_isolates_quality_and_preserves_legacy_replay(self) -> None:
        with tempfile.TemporaryDirectory(prefix="frame-colab-run-id-") as directory:
            root = pathlib.Path(directory)
            db = root / "tasks.db"
            colab.ensure_batch_schema(db)
            ledger = colab.TaskLedger(db)
            frame = root / "first.png"
            frame.write_bytes(b"\x89PNG\r\n\x1a\n")
            out_dir = root / "outputs" / "colab-ltx"
            out_dir.mkdir(parents=True, exist_ok=True)
            fake_facts = {"sha256": "deadbeef", "width": 1280, "height": 720, "duration_ms": 5000}

            # 1) 已落盘低精度显式 --task-id：默认可重放；换 diff/none 或改 offload 必须明确失败，绝不返回旧成片
            low_mp4 = out_dir / "explicit-conv-1.mp4"
            low_mp4.write_bytes(b"ftypmp42")
            ledger.create_or_get(
                task_id="explicit-conv-1",
                kind="colab_ltx",
                idempotency_key="explicit-conv-1",
                request={"model": "Lightricks/LTX-2.5-distilled", "vae_variant": "conv", "quantization": "fp8-cast", "offload": "auto"},
                external_meta={"session_name": "vf-ltx-explicit-conv-1"},
            )
            ledger.update("explicit-conv-1", status="downloaded", local_file=low_mp4)

            def run_cli(*extra: str) -> dict:
                args = self.parser.parse_args([
                    "run", "--state-dir", str(root), "--first-frame", str(frame), "--prompt", "fixture", *extra,
                ])
                with patch.object(colab, "resolve_web_driver_and_ledger", return_value=(root, ledger, self.driver)), \
                     patch.object(colab, "verify_media_file", return_value=fake_facts):
                    return colab.cmd_run(args)

            replayed = run_cli("--task-id", "explicit-conv-1")
            self.assertTrue(replayed["replayed"])
            self.assertEqual(replayed["local_file"], str(low_mp4))
            for bad_flags in (
                ("--task-id", "explicit-conv-1", "--vae-variant", "diff", "--quantization", "none"),
                ("--task-id", "explicit-conv-1", "--vae-variant", "diff", "--quantization", "none", "--force-new"),
                ("--task-id", "explicit-conv-1", "--vae-variant", "diff"),
                ("--task-id", "explicit-conv-1", "--quantization", "none"),
                ("--task-id", "explicit-conv-1", "--offload", "cpu"),
            ):
                with self.subTest(cmd_run_mismatch=bad_flags), self.assertRaises(colab.ColabOwnershipError):
                    run_cli(*bad_flags)
            self.driver.run.assert_not_called()

            # 2) 旧版账本行（request 缺省质量字段）：历史默认 conv/fp8-cast/auto 兼容重放，传 diff/none 仍拒绝
            legacy_mp4 = out_dir / "legacy-explicit-1.mp4"
            legacy_mp4.write_bytes(b"ftypmp42")
            ledger.create_or_get(
                task_id="legacy-explicit-1",
                kind="colab_ltx",
                idempotency_key="legacy-explicit-1",
                request={"model": "Lightricks/LTX-2.5-distilled", "prompt": "legacy"},
                external_meta={"session_name": "vf-ltx-legacy-explicit-1"},
            )
            ledger.update("legacy-explicit-1", status="downloaded", local_file=legacy_mp4)

            self.assertTrue(run_cli("--task-id", "legacy-explicit-1")["replayed"])
            for bad_flags in (
                ("--task-id", "legacy-explicit-1", "--vae-variant", "diff", "--quantization", "none"),
                ("--task-id", "legacy-explicit-1", "--offload", "disk"),
            ):
                with self.subTest(legacy_cmd_run_mismatch=bad_flags), self.assertRaises(colab.ColabOwnershipError):
                    run_cli(*bad_flags)
            self.driver.run.assert_not_called()

    def test_allocation_unconfirmed_preserves_sanitized_503_timeout_refusal_across_query_and_restart(self) -> None:
        with tempfile.TemporaryDirectory(prefix="frame-colab-unconfirmed-") as directory:
            root = pathlib.Path(directory)
            db_path = root / "tasks.db"
            colab.ensure_batch_schema(db_path)
            ledger = colab.TaskLedger(db_path)
            frame = root / "first.png"
            frame.write_bytes(b"\x89PNG\r\n\x1a\n")
            fake_facts = {"sha256": "deadbeef", "width": 1280, "height": 720, "duration_ms": 5000}

            # 1) 真实 H100 400 拒卡后 A100 POST 503（含 Rich 折行与敏感 query/token/cookie/header 混入）
            secret_token = "hf_SecretTokenShouldNeverLeak987654"
            secret_oauth = "ya29.a0FakeSecretOAuthTokenDoNotStore"
            secret_cookie = "SID=FakeCookieSecretValue12345"
            secret_nbh = "SECRET_NBH_QUERY_PARAM_999"
            rich_503_stderr = (
                f"Authorization: Bearer {secret_oauth}\n"
                f"Cookie: {secret_cookie}\n"
                "╭───────────────────── Traceback (most recent call last) ──────────────────────╮\n"
                "│ in new:167                                                                   │\n"
                "╰──────────────────────────────────────────────────────────────────────────────╯\n"
                "ColabRequestError: Failed to issue request POST \n"
                f"https://colab.research.google.com/tun/m/assign?nbh={secret_nbh}&token={secret_token}&variant=GPU&accelerator=\n"
                "A100&shape=hm: Service Unavailable\n"
            )

            drv_503 = Mock(spec=colab.ColabCliDriver)
            drv_503.binary_exists.return_value = True
            drv_503.list_sessions.return_value = []
            drv_503.query_usage_cu.return_value = 2535.67
            drv_503.local_store_entry.return_value = None
            drv_503.run.side_effect = [
                colab.ColabCommandError(["new"], 1, "", "[colab] Backend rejected accelerator 'H100'."),
                colab.ColabCommandError(["new"], 1, "", rich_503_stderr),
            ]

            submit_argv = [
                "submit", "--attempt-id", "att-503-1", "--request-identity", "req-503-1",
                "--run-id", "run-503-batch", "--batch-id", "run-503-batch", "--batch-total-shots", "3", "--shot-seq", "1",
                "--gpu", "H100", "--gpu-fallbacks", "A100", "--vae-variant", "diff", "--quantization", "none",
                "--first-frame", str(frame), "--prompt", "fixture", "--hf-token", secret_token,
            ]
            with patch.object(colab, "resolve_web_driver_and_ledger", return_value=(root, ledger, drv_503)), \
                 patch.object(colab, "verify_media_file", return_value=fake_facts):
                first = colab.cmd_submit(self.parser.parse_args(submit_argv))

            self.assertEqual(first["state"], "unknown", first)
            self.assertTrue(first["stableUnknown"])
            self.assertIsNone(first["providerTaskId"])
            self.assertEqual(first["allocationError"], {"gpu": "A100", "http_status": 503, "http_method": "POST", "timed_out": False})
            self.assertIn("A100", first["message"])
            self.assertIn("HTTP 503", first["message"])
            self.assertIn("POST", first["message"])
            self.assertIn("H100（400）", first["message"])
            self.assertEqual(first["usage"]["externalUnit"], "colab_cu")
            self.assertEqual(first["usage"]["colab"]["requestedGpu"], "H100")
            self.assertEqual(first["usage"]["colab"]["refusals"], [{"gpu": "H100", "reason": "accelerator_rejected"}])
            self.assertEqual(first["usage"]["colab"]["batchSize"], 3)
            self.assertEqual(drv_503.run.call_count, 2)
            self.assertTrue(all(call.kwargs["extra_env"]["COLAB_CLI_ASSIGN_RETRIES"] == "0" for call in drv_503.run.call_args_list))

            # 严禁将任何 stderr/URL/query/cookie/token 原文写入账本或返回 JSON
            raw_db_dump = json.dumps(ledger.get("att-503-1"), ensure_ascii=False) + json.dumps(first, ensure_ascii=False)
            for forbidden in (secret_token, secret_oauth, secret_cookie, secret_nbh, "https://", "colab.research.google.com", "Traceback", "Service Unavailable"):
                self.assertNotIn(forbidden, raw_db_dump)

            # 模拟进程重启（全新 TaskLedger 与空活跃实例列表）：正常 query、同任务重放 submit、cancel 必须保持原诊断，
            # 绝不因 0 活跃实例擅自标 failed，也绝不新增任何分配调用
            drv_503.run.reset_mock()
            drv_503.run.side_effect = AssertionError("must not invoke colab new again")
            restarted_ledger = colab.TaskLedger(db_path)
            with patch.object(colab, "resolve_web_driver_and_ledger", return_value=(root, restarted_ledger, drv_503)), \
                 patch.object(colab, "verify_media_file", return_value=fake_facts):
                queried = colab.cmd_query(self.parser.parse_args(["query", "--attempt-id", "att-503-1", "--request-identity", "req-503-1"]))
                replayed = colab.cmd_submit(self.parser.parse_args(submit_argv))
                cancelled = colab.cmd_cancel(self.parser.parse_args(["cancel", "--attempt-id", "att-503-1", "--request-identity", "req-503-1"]))
            for obs in (queried, replayed, cancelled):
                self.assertEqual(obs["state"], "unknown", obs)
                self.assertTrue(obs["stableUnknown"])
                self.assertEqual(obs["message"], first["message"])
                self.assertEqual(obs["allocationError"], first["allocationError"])
                self.assertEqual(obs["usage"]["colab"]["refusals"], [{"gpu": "H100", "reason": "accelerator_rejected"}])
            drv_503.run.assert_not_called()

            # 2) 标准 requests.HTTPError（含 503 但无 HTTP 方法，含 Rich 折行与敏感 query）：保留 A100 + 503，不写方法
            std_http_503_stderr = (
                "╭───────────────────── Traceback (most recent call last) ──────────────────────╮\n"
                "│ in assign:446                                                                │\n"
                "╰──────────────────────────────────────────────────────────────────────────────╯\n"
                "requests.exceptions.HTTPError: 503 Server Error: Service Unavailable for url: \n"
                f"https://colab.research.google.com/tun/m/assign?nbh={secret_nbh}&token={secret_token}&accelerator=\n"
                "A100&shape=hm\n"
            )
            drv_nomethod = Mock(spec=colab.ColabCliDriver)
            drv_nomethod.binary_exists.return_value = True
            drv_nomethod.list_sessions.return_value = []
            drv_nomethod.query_usage_cu.return_value = 2535.67
            drv_nomethod.local_store_entry.return_value = None
            drv_nomethod.run.side_effect = [
                colab.ColabCommandError(["new"], 1, "", std_http_503_stderr),
            ]
            with patch.object(colab, "resolve_web_driver_and_ledger", return_value=(root, restarted_ledger, drv_nomethod)), \
                 patch.object(colab, "verify_media_file", return_value=fake_facts):
                nomethod_res = colab.cmd_submit(self.parser.parse_args([
                    "submit", "--attempt-id", "att-503-nomethod", "--gpu", "A100",
                    "--first-frame", str(frame), "--prompt", "fixture", "--hf-token", secret_token,
                ]))
            self.assertEqual(nomethod_res["state"], "unknown")
            self.assertEqual(nomethod_res["allocationError"], {"gpu": "A100", "http_status": 503, "timed_out": False})
            self.assertNotIn("http_method", nomethod_res["allocationError"])
            self.assertIn("A100 分配返回 HTTP 503", nomethod_res["message"])
            self.assertNotIn("POST", nomethod_res["message"])
            self.assertNotIn("GET", nomethod_res["message"])
            for forbidden in (secret_token, secret_nbh, "https://", "Service Unavailable"):
                self.assertNotIn(forbidden, json.dumps(nomethod_res, ensure_ascii=False))

            # 3) 只有超时（外层子进程超时与终端 ReadTimeout）：精确记录 timed_out=True，不含 http_status/http_method，跨查询保持
            for att_id, timeout_exc in (
                ("att-timeout-subproc", colab.ColabCommandError(["new"], 124, "", "", timed_out=True)),
                ("att-timeout-read", colab.ColabCommandError(
                    ["new"], 1, "",
                    "╭───────────────────── Traceback (most recent call last) ──────────────────────╮\n"
                    "│ in new:167                                                                   │\n"
                    "╰──────────────────────────────────────────────────────────────────────────────╯\n"
                    "ReadTimeout: HTTPSConnectionPool(host='colab.research.google.com', port=443): \n"
                    "Read timed out. (read timeout=40.0)\n",
                )),
            ):
                with self.subTest(timeout_case=att_id):
                    drv_to = Mock(spec=colab.ColabCliDriver)
                    drv_to.binary_exists.return_value = True
                    drv_to.list_sessions.return_value = []
                    drv_to.query_usage_cu.return_value = 2535.67
                    drv_to.local_store_entry.return_value = None
                    drv_to.run.side_effect = [timeout_exc]
                    with patch.object(colab, "resolve_web_driver_and_ledger", return_value=(root, restarted_ledger, drv_to)), \
                         patch.object(colab, "verify_media_file", return_value=fake_facts):
                        to_res = colab.cmd_submit(self.parser.parse_args([
                            "submit", "--attempt-id", att_id, "--gpu", "A100",
                            "--first-frame", str(frame), "--prompt", "fixture", "--hf-token", secret_token,
                        ]))
                    self.assertEqual(to_res["state"], "unknown")
                    self.assertEqual(to_res["allocationError"], {"gpu": "A100", "timed_out": True})
                    self.assertNotIn("http_status", to_res["allocationError"])
                    self.assertNotIn("http_method", to_res["allocationError"])
                    self.assertIn("A100 分配超时", to_res["message"])
                    drv_to.run.reset_mock()
                    drv_to.run.side_effect = AssertionError("must not allocate again on query")
                    with patch.object(colab, "resolve_web_driver_and_ledger", return_value=(root, colab.TaskLedger(db_path), drv_to)):
                        to_q = colab.cmd_query(self.parser.parse_args(["query", "--attempt-id", att_id]))
                    self.assertEqual(to_q["state"], "unknown")
                    self.assertEqual(to_q["message"], to_res["message"])
                    self.assertEqual(to_q["allocationError"], to_res["allocationError"])
                    drv_to.run.assert_not_called()

            # 4) 故意将 503/ReadTimeout 放入查询参数、敏感头、不相关日志行或其它服务 URL：绝不误判状态码/超时，永不存原文
            for label, bad_stderr in (
                ("query_param_503", f"ConnectionError: https://colab.research.google.com/tun/m/assign?nbh={secret_nbh}&status=503&reason=Service+Unavailable&timeout=ReadTimeout\n"),
                ("unrelated_header_and_log_503", f"Authorization: Bearer {secret_oauth} HTTP 503\nCookie: {secret_cookie}; err=503 Service Unavailable\nDEBUG upstream returned 503 Service Unavailable\n"),
                ("other_service_colab_req_err", "ColabRequestError: Failed to issue request POST https://other.example.com/tun/m/assign: Service Unavailable\n"),
                ("other_service_http_err", "requests.exceptions.HTTPError: 503 Server Error: Service Unavailable for url: https://other.example.com/api\n"),
                ("earlier_503_before_other_terminal", "ColabRequestError: Failed to issue request POST https://colab.research.google.com/tun/m/assign: Service Unavailable\n\nConnectionError: connection reset\n"),
            ):
                with self.subTest(non_match=label):
                    diag = colab.extract_allocation_boundary_diagnostic(
                        colab.ColabCommandError(["new"], 1, "", bad_stderr),
                        gpu="A100",
                    )
                    self.assertEqual(diag, {"gpu": "A100", "timed_out": False})
                    self.assertNotIn("http_status", diag)
                    self.assertNotIn("http_method", diag)
                    dumped = json.dumps(diag, ensure_ascii=False)
                    for forbidden in (secret_token, secret_oauth, secret_cookie, secret_nbh, "https://", "Cookie"):
                        self.assertNotIn(forbidden, dumped)

            # 5) 崩溃后隔离会话库已有归属回执：按原机制恢复而不覆盖/不重分配，且保留已知 H100 拒卡证据
            rec_ledger = colab.TaskLedger(db_path)
            rec_ledger.create_or_get(
                task_id="att-recover-owned",
                kind="colab_ltx_web",
                idempotency_key="req-recover-owned",
                request={"preset": "720p", "execution": {"gpu_candidates": ["H100", "A100"], "high_mem": True, "mount_drive": False, "cache_dir": "/content/models/ltx-2.5"}},
                external_meta={
                    "session_name": "vf-att-recover-owned",
                    "confirmed_endpoint": None,
                    "allocation_refusals": [{"gpu": "H100", "reason": "accelerator_rejected"}],
                    "job_launched": False,
                },
            )
            rec_ledger.update("att-recover-owned", status="allocating")
            drv_rec = Mock(spec=colab.ColabCliDriver)
            drv_rec.local_store_entry.return_value = {"endpoint": "own-a100-rec", "accelerator": "A100"}
            recovered = colab.reconcile_interrupted_allocation(
                drv_rec,
                rec_ledger,
                rec_ledger.get("att-recover-owned"),
                allocation_error={"gpu": "A100", "http_status": 503, "http_method": "POST", "timed_out": False},
            )
            self.assertEqual(recovered["status"], "allocated_unlaunched")
            self.assertEqual(recovered["external_meta"]["confirmed_endpoint"], "own-a100-rec")
            self.assertEqual(recovered["external_meta"]["gpu"], "A100")
            self.assertEqual(recovered["external_meta"]["allocation_refusals"], [{"gpu": "H100", "reason": "accelerator_rejected"}])
            drv_rec.run.assert_not_called()

    def test_cmd_cancel_single_job_downloaded_releases_uncleaned_gpu(self) -> None:
        with tempfile.TemporaryDirectory(prefix="frame-colab-cancel-dl-") as directory:
            root = pathlib.Path(directory)
            db_path = root / "tasks.db"
            colab.ensure_batch_schema(db_path)
            ledger = colab.TaskLedger(db_path)
            mp4 = root / "outputs" / "colab-ltx" / "att-dl-leak.mp4"
            mp4.parent.mkdir(parents=True, exist_ok=True)
            mp4.write_bytes(b"ftypmp42")
            ledger.create_or_get(
                task_id="att-dl-leak",
                kind="colab_ltx_web",
                idempotency_key="req-dl-leak",
                request={"attempt_id": "att-dl-leak", "preset": "720p"},
                external_meta={
                    "session_name": "vf-single-dl",
                    "confirmed_endpoint": "ep-single-dl",
                    "runtime_cleaned": False,
                    "gpu": "L4",
                },
            )
            ledger.update("att-dl-leak", status="downloaded", local_file=mp4)

            args = self.parser.parse_args(["cancel", "--state-dir", str(root), "--attempt-id", "att-dl-leak"])
            drv = Mock(spec=colab.ColabCliDriver)
            drv.stop_owned_session.return_value = {"runtime_cleaned": False, "error": "still stopping"}
            with patch.object(colab, "resolve_web_driver_and_ledger", return_value=(root, ledger, drv)):
                unconfirmed = colab.cmd_cancel(args)
            self.assertEqual(unconfirmed["state"], "unknown")
            drv.stop_owned_session.assert_called_once_with("vf-single-dl", "ep-single-dl")

            drv.reset_mock()
            drv.stop_owned_session.return_value = {"runtime_cleaned": True, "release_ms": 42}
            fake_facts = {"sha256": "deadbeef", "width": 1280, "height": 720, "duration_ms": 5000}
            with patch.object(colab, "resolve_web_driver_and_ledger", return_value=(root, ledger, drv)), \
                 patch.object(colab, "observe_delta_after_stop", return_value=0.05), \
                 patch.object(colab, "verify_media_file", return_value=fake_facts):
                settled = colab.cmd_cancel(args)
            self.assertEqual(settled["state"], "succeeded")
            drv.stop_owned_session.assert_called_once_with("vf-single-dl", "ep-single-dl")
            self.assertTrue(ledger.get("att-dl-leak")["external_meta"]["runtime_cleaned"])


if __name__ == "__main__":
    unittest.main()
