"""Zero-CU tests for the Frame web Colab scheduler; no real CLI, auth, or network."""
from __future__ import annotations

import importlib.util
import json
import os
import pathlib
import shutil
import signal
import subprocess
import sys
import tempfile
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


class ColabWebExecutorTest(unittest.TestCase):
    def setUp(self) -> None:
        self.parser = colab.build_parser()
        self.driver = Mock(spec=colab.ColabCliDriver)
        self.driver.local_store_entry.return_value = None

    def submit_args(self, *args: str):
        return self.parser.parse_args(["submit", "--attempt-id", "att-fake", "--first-frame", "ignore.png", "--prompt", "fixture", *args])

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


if __name__ == "__main__":
    unittest.main()
