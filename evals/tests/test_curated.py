import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from zuse_harbor import curated
from zuse_harbor.runner import digest_tree


class CuratedTasks(unittest.TestCase):
    def test_normalization_preserves_assertions_and_reference_and_pins_setup(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            upstream = root / "upstream"
            for folder in ("environment/workspace", "solution", "tests"):
                (upstream / folder).mkdir(parents=True)
            (upstream / "environment/workspace/task.py").write_text("def add(a,b): return a-b\n")
            (upstream / "tests/test_outputs.py").write_text("assert add(1,2) == 3\n")
            (upstream / "tests/test.sh").write_text("uv add pytest\n")
            (upstream / "solution/solve.sh").write_text("reference solution\n")
            (upstream / "environment/Dockerfile").write_text("FROM python:latest\n")
            (upstream / "task.toml").write_text('version="1.0"\n[agent]\ntimeout_sec=600\n[verifier]\ntimeout_sec=600\n[environment]\nallow_internet = true\ndocker_image="untrusted:latest"\n')
            recipe = {"version": curated.RECIPE_VERSION, "images": {"humanevalfix": "python@sha256:" + "a" * 64}}
            with patch.object(curated, "WORK", root / "cache"):
                target = curated.normalize_package(upstream, "humanevalfix", "bigcode/python-0", "sha256:fixture", recipe)
                first = digest_tree(target)
                self.assertEqual(curated.normalize_package(upstream, "humanevalfix", "bigcode/python-0", "sha256:fixture", recipe), target)
                self.assertEqual(digest_tree(target), first)
                self.assertEqual((target / "tests/test_outputs.py").read_bytes(), (upstream / "tests/test_outputs.py").read_bytes())
                self.assertEqual((target / "solution/solve.sh").read_bytes(), (upstream / "solution/solve.sh").read_bytes())
                config = (target / "task.toml").read_text()
                self.assertNotIn("docker_image", config)
                self.assertIn("allow_internet = false", config)
                self.assertIn("timeout_sec=60.0", config)
                self.assertIn("python@sha256:", (target / "environment/Dockerfile").read_text())
                self.assertNotIn("uv ", (target / "tests/test.sh").read_text())
                self.assertEqual(json.loads((target / "zuse-provenance.json").read_text())["upstream_name"], "bigcode/python-0")

    def test_task_name_cannot_escape_cache(self):
        with tempfile.TemporaryDirectory() as directory:
            with self.assertRaisesRegex(ValueError, "Unsafe upstream task name"):
                curated.normalize_package(Path(directory), "humanevalfix", "../..", "fixture", {})
