"""Run retention uses version metadata without archiving project source files."""
import argparse
import asyncio
import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch

from zuse_harbor import runner


class Retention(unittest.TestCase):
    def test_new_run_keeps_task_and_version_metadata_without_project_source(self):
        fixture = runner.ROOT / "evals/smoke/fix-sum"
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            suites, runs = root / "configs", root / "runs"
            suites.mkdir()
            (root / "agent.ts").write_text("project source must not be copied", encoding="utf-8")
            (suites / "fixture.json").write_text(json.dumps({"benchmarks": [
                {"name": "fixture", "dataset": {"path": str(fixture.parent)}}]}), encoding="utf-8")
            args = argparse.Namespace(suite="fixture", benchmark=None, baseline=None, rpm=30, agent="nop", label="retention-test", limit=None)
            download = SimpleNamespace(results=[SimpleNamespace(path=fixture, resolved_git_commit_id=None, content_hash=None)])
            def git(*args):
                if args == ("rev-parse", "HEAD"):
                    return "a" * 40
                if args == ("status", "--porcelain"):
                    return " M agent.ts"
                raise AssertionError(f"Unexpected Git command: {args}")
            with patch.object(runner, "ROOT", root), patch.object(runner, "SUITES", suites), patch.object(runner, "RUNS", runs), \
                    patch.object(runner, "git", side_effect=git), patch.object(runner, "current_source_hash", return_value="source-fingerprint"), \
                    patch("harbor.tasks.client.TaskClient.download_tasks", new=AsyncMock(return_value=download)), \
                    patch.object(runner, "execute_run", new_callable=AsyncMock) as execute:
                asyncio.run(runner.new_run(args))
            run = next(runs.iterdir())
            manifest = json.loads((run / "manifest.json").read_text(encoding="utf-8"))
            self.assertEqual(manifest["source_retention"], "metadata-only")
            self.assertEqual(manifest["source_hash"], "source-fingerprint")
            self.assertEqual(manifest["harness_commit"], "a" * 40)
            self.assertTrue(manifest["dirty"])
            self.assertFalse((run / "source").exists())
            self.assertFalse((run / "source.diff").exists())
            self.assertFalse((run / "agent.ts").exists())
            self.assertTrue((run / "tasks/fixture/fix-sum/instruction.md").exists())
            execute.assert_awaited_once_with(run)
