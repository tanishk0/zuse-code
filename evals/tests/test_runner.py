"""Run retention uses version metadata without archiving project source files."""
import argparse
import asyncio
import json
import tempfile
import unittest
from datetime import datetime, timezone
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from zuse_harbor import runner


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
            (root / "agent.ts").write_text("project source must not be copied", encoding="utf-8")
            (suites / "fixture.json").write_text(json.dumps({"benchmarks": [
                {"name": "fixture", "adapter": "swebench-lite", "dataset": {}}]}), encoding="utf-8")
            args = argparse.Namespace(suite="fixture", baseline=None, rpm=30, agent="zuse", label="retention-test", limit=None)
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
