"""Run retention uses version metadata without archiving project source files."""
import argparse
import asyncio
import contextlib
import io
import json
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from zuse_harbor import runner


class Batching(unittest.IsolatedAsyncioTestCase):
    async def execute(self, counts, limits=None, remaining=None, cancel=False):
        """Exercise the runner's job hooks without containers or provider requests."""
        events = []

        class Job:
            def __init__(self, config):
                self.name = config.job_name
                self.tasks = config.tasks
                self.hook = None

            def on_trial_started(self, hook):
                self.hook = hook

            async def run(self):
                tasks = self.tasks if remaining is None else self.tasks[:remaining[self.name]]
                for index, _task in enumerate(tasks):
                    if self.hook:
                        await self.hook(SimpleNamespace())
                    events.append((self.name, index))

        async def pause(seconds):
            events.append(("pause", seconds))
            if cancel:
                raise asyncio.CancelledError

        with tempfile.TemporaryDirectory() as directory:
            path = Path(directory)
            benchmarks = []
            for index, count in enumerate(counts):
                name = f"benchmark-{index}"
                identities, tasks = [], []
                for task_index in range(count):
                    task_path = path / "tasks" / name / str(task_index)
                    task_path.mkdir(parents=True)
                    (task_path / "instruction.md").write_text("fixture", encoding="utf-8")
                    identities.append({"name": str(task_index), "source_digest": runner.digest_tree(task_path)})
                    tasks.append({"path": str(task_path), "source": name})
                config = path / f"{name}.config.json"
                config.write_text(json.dumps({"job_name": name, "jobs_dir": str(path / "harbor"),
                    "tasks": tasks, "agents": [{"name": "nop"}], "n_concurrent_trials": 1}), encoding="utf-8")
                benchmarks.append({"name": name, "tasks": identities, "config_sha256": runner.sha256(config)})
            (path / "manifest.json").write_text(json.dumps({"status": "ready", "source_hash": "fixture",
                "harbor_version": runner.importlib.metadata.version("harbor"), "agent": "nop",
                "execution_limits": limits if limits is not None else {"batch_size": 10, "batch_interval_seconds": 60},
                "benchmarks": benchmarks}), encoding="utf-8")
            with patch.object(runner, "current_source_hash", return_value="fixture"), \
                    patch("harbor.job.Job.create", new=AsyncMock(side_effect=Job)), \
                    patch.object(runner.asyncio, "sleep", side_effect=pause), \
                    patch.object(runner, "generate") as report, patch.object(runner, "print_summary"), \
                    contextlib.redirect_stdout(io.StringIO()):
                if cancel:
                    with self.assertRaises(asyncio.CancelledError):
                        await runner.execute_run(path)
                else:
                    await runner.execute_run(path)
                report.assert_called_once_with(path)
        return events

    async def test_batches_span_benchmarks_and_do_not_pause_at_the_end(self):
        events = await self.execute([7, 14])
        self.assertEqual([index for index, event in enumerate(events) if event[0] == "pause"], [10, 21])
        self.assertEqual(events[10], ("pause", 60))
        self.assertEqual(events[-1], ("benchmark-1", 13))
        self.assertNotIn(("pause", 60), await self.execute([10]))

    async def test_custom_batches_and_disabled_or_legacy_runs(self):
        events = await self.execute([5], {"batch_size": 2, "batch_interval_seconds": 300})
        self.assertEqual(events, [("benchmark-0", 0), ("benchmark-0", 1), ("pause", 300),
                                  ("benchmark-0", 2), ("benchmark-0", 3), ("pause", 300), ("benchmark-0", 4)])
        for limits in ({"batch_size": 2, "batch_interval_seconds": 0}, {}):
            self.assertEqual(len(await self.execute([5], limits)), 5)

    async def test_resume_counts_only_trials_actually_executed(self):
        events = await self.execute([30, 30], remaining={"benchmark-0": 3, "benchmark-1": 8})
        self.assertEqual(len(events), 12)
        self.assertEqual(events[10], ("pause", 60))
        self.assertEqual(events[-1], ("benchmark-1", 7))

    async def test_cancellation_during_pause_prevents_the_next_trial_and_keeps_report(self):
        events = await self.execute([11], cancel=True)
        self.assertEqual(len(events), 11)
        self.assertEqual(events[-1], ("pause", 60))

    def test_rejects_invalid_batch_options(self):
        for value in ("0", "-1"):
            with self.assertRaises(argparse.ArgumentTypeError):
                runner.positive_integer(value)
        for value in ("-1", "nan", "inf"):
            with self.assertRaises(argparse.ArgumentTypeError):
                runner.interval_seconds(value)


class RetryFailures(unittest.IsolatedAsyncioTestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.job = self.root / "harbor" / "fixture"
        self.tasks = [self.root / "tasks" / "fixture" / str(i) for i in range(8)]
        self.benchmark = {"name": "fixture", "tasks": []}
        for i, error in enumerate(["ZuseInfrastructureError", "ZuseAgentError", "AgentTimeoutError",
                                   "VerifierError", "ZuseConfigurationError", "ZuseInfrastructureError",
                                   "UnicodeDecodeError"]):
            self.record(str(i), i, error, valid=i in (1, 5))

    def record(self, name, index, error=None, valid=True):
        trial = self.job / name
        trial.mkdir(parents=True)
        (trial / "config.json").write_text(json.dumps({"task": {"path": str(self.tasks[index])}}))
        (trial / "result.json").write_text(json.dumps({"reward_valid": valid,
            "finished_at": f"2026-10-01T00:00:0{7-index}Z",
            "exception_info": {"exception_type": error} if error else None}))

    def test_oldest_first_and_restore_after_interruption(self):
        selected = runner.failed_trials(self.root, [self.benchmark])
        self.assertEqual(selected, [self.job / "6", self.job / "0"])
        self.assertEqual(runner.failed_trials(self.root, [self.benchmark], 1), selected[:1])
        with self.assertRaises(asyncio.CancelledError):
            with runner.archive_failures(self.root, selected):
                self.record("cancelled", 6, "CancelledError", False)
                raise asyncio.CancelledError
        self.assertEqual(runner.failed_trials(self.root, [self.benchmark]), selected)
        self.assertFalse((self.job / "cancelled").exists())

    async def test_retry_only_and_merge(self):
        config = self.root / "fixture.config.json"
        config.write_text(json.dumps({"job_name": "fixture", "jobs_dir": str(self.root / "harbor"),
            "tasks": [{"path": str(path)} for path in self.tasks], "agents": [{"name": "nop"}]}))
        self.benchmark["config_sha256"] = runner.sha256(config)
        (self.root / "manifest.json").write_text(json.dumps({"status": "ready", "source_hash": "fixture",
            "harbor_version": runner.importlib.metadata.version("harbor"), "agent": "nop",
            "execution_limits": {}, "benchmarks": [self.benchmark]}))
        before = {f: f.read_bytes() for f in self.job.glob("*/result.json") if f.parent.name != "6"}
        job = SimpleNamespace(_remaining_trial_configs=[
            SimpleNamespace(task=SimpleNamespace(path=self.tasks[i])) for i in (6, 7)])

        async def run():
            self.assertEqual([t.task.path for t in job._remaining_trial_configs], [self.tasks[6]])
            self.record("replacement", 6)

        job.run = run
        with patch.object(runner, "current_source_hash", return_value="fixture"), \
                patch("harbor.job.Job.create", new=AsyncMock(return_value=job)), \
                patch.object(runner, "generate") as generate, patch.object(runner, "print_summary"):
            await runner.execute_run(self.root, retry_failed=True, limit=1)
            generate.assert_called_once_with(self.root)
        self.assertEqual(runner.failed_trials(self.root, [self.benchmark]), [self.job / "0"])
        self.assertEqual(len(list(self.job.glob("*/result.json"))), 7)
        self.assertEqual(len(list(self.root.glob("failed-attempts/fixture/6-*/result.json"))), 1)
        for path, data in before.items():
            self.assertEqual(path.read_bytes(), data)


class Retention(unittest.TestCase):
    def test_unavailable_docker_has_actionable_error(self):
        with patch.object(runner.subprocess, "check_output", side_effect=FileNotFoundError):
            with self.assertRaisesRegex(ValueError, "Start Docker Desktop's Linux engine"):
                runner.require_docker()

    def test_benchmark_smoke_keeps_benchmark_deadlines(self):
        suite = json.loads((runner.SUITES / "benchmarks-smoke.json").read_text(encoding="utf-8"))
        self.assertNotIn("agent_timeout_seconds", suite)

    def test_runs_keep_separate_metadata_and_tasks_with_shared_runtime(self):
        fixture = runner.ROOT / "evals/smoke/fix-sum"
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            suites, runs = root / "configs", root / "runs"
            suites.mkdir()
            cache = root / ".cache"
            cache.mkdir()
            runtime = cache / "runtime-fixture.tar.gz"
            runtime.write_bytes(b"shared tool runtime")
            runtime.with_suffix(".json").write_text('{"version": "fixture"}', encoding="utf-8")
            (root / "src").mkdir()
            (root / "src/agent.ts").write_text('export const AGENT_PROMPT_VERSION = "fixture-v5";', encoding="utf-8")
            (suites / "fixture.json").write_text(json.dumps({"benchmarks": [
                {"name": "fixture", "adapter": "swebench-lite", "dataset": {}}]}), encoding="utf-8")
            args = argparse.Namespace(suite="fixture", baseline=None, rpm=30, agent="zuse", label="retention-test", limit=None,
                                      batch_size=10, batch_interval=60)
            download = SimpleNamespace(results=[SimpleNamespace(path=fixture, resolved_git_commit_id=None, content_hash=None)])
            def git(*args):
                if args == ("rev-parse", "HEAD"):
                    return "a" * 40
                if args == ("status", "--porcelain"):
                    return " M agent.ts"
                raise AssertionError(f"Unexpected Git command: {args}")
            with patch.object(runner, "ROOT", root), patch.object(runner, "SUITES", suites), patch.object(runner, "RUNS", runs), \
                    patch.object(runner, "CACHE", cache), patch.object(runner, "datetime") as clock, \
                    patch.dict("os.environ", {"ZUSE_API_KEY": "fixture-key"}), \
                    patch.object(runner, "model_settings", return_value={"model": "fixture", "baseUrl": "http://fixture.invalid"}), \
                    patch.object(runner, "prepare_runtime", return_value=runtime), \
                    patch("zuse_harbor.swebench_lite.prepare_lite", return_value=fixture.parent), \
                    patch.object(runner, "git", side_effect=git), patch.object(runner, "current_source_hash", return_value="source-fingerprint"), \
                    patch("harbor.tasks.client.TaskClient.download_tasks", new=AsyncMock(return_value=download)), \
                    patch.object(runner, "execute_run", new_callable=AsyncMock) as execute:
                clock.now.return_value = datetime(2026, 12, 10, tzinfo=timezone.utc)
                asyncio.run(runner.new_run(args))
                asyncio.run(runner.new_run(args))
            created = list(runs.iterdir())
            self.assertEqual(len(created), 2)
            for run in created:
                self.assertTrue(run.name.startswith("20261210T000000Z-"))
                manifest = json.loads((run / "manifest.json").read_text(encoding="utf-8"))
                self.assertEqual(manifest["run_id"], run.name)
                self.assertEqual(manifest["source_retention"], "metadata-only")
                self.assertEqual(manifest["source_hash"], "source-fingerprint")
                self.assertEqual(manifest["execution_limits"]["batch_size"], 10)
                self.assertEqual(manifest["prompt_version"], "fixture-v5")
                self.assertEqual(manifest["execution_limits"]["shell_tools"], ["exec_command", "write_stdin"])
                self.assertEqual(manifest["execution_limits"]["batch_interval_seconds"], 60)
                self.assertEqual(manifest["harness_commit"], "a" * 40)
                self.assertTrue(manifest["dirty"])
                self.assertFalse((run / "source").exists())
                self.assertFalse((run / "source.diff").exists())
                self.assertFalse((run / "agent.ts").exists())
                self.assertFalse((run / "runtime.tar.gz").exists())
                self.assertEqual(manifest["runtime"], str(runtime))
                self.assertEqual(manifest["runtime_sha256"], runner.sha256(runtime))
                self.assertEqual((run / "runtime.json").read_bytes(), runtime.with_suffix(".json").read_bytes())
                self.assertTrue((run / "tasks/fixture/fix-sum/instruction.md").exists())
                config = json.loads((run / "fixture.config.json").read_text(encoding="utf-8"))
                self.assertEqual(config["jobs_dir"], str(run / "harbor"))
                self.assertTrue(Path(config["tasks"][0]["path"]).is_relative_to(run))
                self.assertEqual(config["agents"][0]["kwargs"]["runtime"], str(runtime))
                self.assertEqual(config["agents"][0]["kwargs"]["python_environment"], "testbed")
                execute.assert_any_await(run)
            self.assertEqual(execute.await_count, 2)
