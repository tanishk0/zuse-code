"""Prepared Python environments must apply to every remote tool, before rollout."""
import json
import shutil
import subprocess
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock

from zuse_harbor.agent import ZuseAgent, ZuseConfigurationError
from zuse_harbor.runtime import sha256


class Environments(unittest.IsolatedAsyncioTestCase):
    async def test_non_git_patch_can_be_applied_with_changed_added_and_deleted_files(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            before, after = root / "before/workspace", root / "after"
            before.mkdir(parents=True)
            after.mkdir()
            (before / "bug.py").write_text("return a-b")
            (after / "bug.py").write_text("return a+b")
            (before / "deleted.py").write_text("old\n")
            (after / "new.py").write_text("new\n")
            agent = self.agent(root)
            agent.baseline, agent.cwd = None, "/app"
            agent.original_workspace = SimpleNamespace(name=str(root / "before"))
            agent.logs_dir.mkdir()
            env = SimpleNamespace(exec=AsyncMock(return_value=SimpleNamespace(return_code=0, stdout="1024 /app", stderr="")),
                download_dir=AsyncMock(side_effect=lambda _remote, local: shutil.copytree(after, local)))
            await agent.capture_patch(env)
            patch_file = agent.logs_dir / "patch.diff"
            self.assertIn("return a+b", patch_file.read_text())
            self.assertFalse((agent.logs_dir / "patch-unavailable.json").exists())
            checked = subprocess.run(["git", "apply", "--check", str(patch_file.resolve())], cwd=before, capture_output=True, text=True)
            self.assertEqual(checked.returncode, 0, checked.stderr)

    def agent(self, root, python_environment=None):
        runtime = root / "runtime.tar.gz"
        runtime.write_bytes(b"fixture")
        return ZuseAgent(logs_dir=root / "logs", runtime=str(runtime), runtime_sha256=sha256(runtime),
                         limiter=str(root / "limiter.json"), python_environment=python_environment)

    async def test_swe_preflight_and_every_tool_use_prepared_python(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            agent = self.agent(root, "testbed")
            python = {"executable": "/opt/miniconda3/envs/testbed/bin/python", "version": "fixture"}
            ok = SimpleNamespace(return_code=0, stdout="", stderr="")
            env = SimpleNamespace(upload_file=AsyncMock(), exec=AsyncMock(side_effect=[
                SimpleNamespace(return_code=0, stdout="x86_64\n/testbed\n/bin/bash\n/bin/tar", stderr=""),
                ok, ok, SimpleNamespace(return_code=0, stdout=json.dumps(python), stderr="")]))
            await agent.setup(env)
            self.assertEqual(json.loads((root / "logs/environment.json").read_text())["python"], python)
            env.exec.side_effect = None
            env.exec.return_value = SimpleNamespace(return_code=0, stdout='{"type":"result","result":{"content":[]}}', stderr="")
            env.exec.reset_mock()
            for name in ("exec_command", "write_stdin", "read"):
                await agent.execute_tool(env, {"name": name, "id": name, "args": {}})
            self.assertEqual(env.exec.await_count, 3)
            for call in env.exec.await_args_list:
                self.assertTrue(call.args[0].startswith("source /opt/miniconda3/bin/activate && conda activate testbed && "))
                self.assertEqual(call.kwargs["cwd"], "/testbed")

    async def test_missing_prepared_environment_is_configuration_failure(self):
        with tempfile.TemporaryDirectory() as directory:
            agent = self.agent(Path(directory), "testbed")
            ok = SimpleNamespace(return_code=0, stdout="", stderr="")
            env = SimpleNamespace(upload_file=AsyncMock(), exec=AsyncMock(side_effect=[
                SimpleNamespace(return_code=0, stdout="x86_64\n/testbed\n/bin/bash\n/bin/tar", stderr=""),
                ok, ok, SimpleNamespace(return_code=1, stdout="", stderr="Environment not found")]))
            with self.assertRaisesRegex(ZuseConfigurationError, "prepared Python environment"):
                await agent.setup(env)

    async def test_default_tools_keep_task_environment(self):
        with tempfile.TemporaryDirectory() as directory:
            agent = self.agent(Path(directory))
            env = SimpleNamespace(exec=AsyncMock(return_value=SimpleNamespace(
                return_code=0, stdout='{"type":"result","result":{}}', stderr="")))
            await agent.execute_tool(env, {"name": "exec_command", "id": "1", "args": {"cmd": "python --version"}})
            self.assertNotIn("conda", env.exec.await_args.args[0])
