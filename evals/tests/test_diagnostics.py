"""Diagnostic selections stay frozen, distinct and useful in saved reports."""
import json
import tempfile
import unittest
from pathlib import Path

from zuse_harbor import diagnostics, runner
from zuse_harbor.report import generate


class Diagnostics(unittest.TestCase):
    def test_thirty_tasks_match_both_suites_with_review_evidence(self):
        standalone = runner.read_json(runner.SUITES / "harness-v1.json")["benchmarks"][0]
        combined = runner.read_json(runner.SUITES / "zuse-extended-v1.json")["benchmarks"]
        self.assertEqual(combined[-1], standalone)
        self.assertEqual([b["name"] for b in combined[:2]], ["humanevalfix", "quixbugs"])
        catalog, _ = diagnostics.load_catalog(standalone["task_catalog"], standalone["task_ids"])
        self.assertEqual(len(catalog["tasks"]), 30)
        self.assertEqual(len({r["repo"] for r in catalog["tasks"]}), 12)
        ids = {r["id"] for r in catalog["tasks"]}
        rejected = {r["id"] for r in catalog["reviewed_exclusions"]}
        self.assertEqual(len(rejected), 30)
        self.assertFalse(ids & rejected)
        for row in catalog["tasks"]:
            self.assertGreater(row["fail_to_pass_count"], 0)
            self.assertGreater(row["pass_to_pass_count"], 0)
            self.assertTrue(row["weakness_tags"])
            self.assertTrue(row["harness_signals"])
            self.assertEqual(row["split"], "development")
            for digest in row["fingerprints"].values():
                self.assertRegex(digest, r"^[a-f0-9]{64}$")
        with self.assertRaisesRegex(ValueError, "match exactly"):
            diagnostics.load_catalog("harness-v1", standalone["task_ids"][:-1])
        with self.assertRaisesRegex(ValueError, "Invalid"):
            diagnostics.load_catalog("../harness-v1", standalone["task_ids"])

    def test_review_detects_instruction_or_verifier_drift(self):
        record = {"repo": "fixture/repo", "base_commit": "a" * 40,
                  "problem_statement": "reported behavior", "test_patch": "behavioral assertions", "patch": "reference"}
        row = {"id": "fixture-1", "repo": record["repo"], "base_commit": record["base_commit"],
               "fingerprints": {key: diagnostics.fingerprint(record[key]) for key in ("problem_statement", "test_patch", "patch")}}
        diagnostics.verify_record(record, row)
        for field in record:
            modified = {**record, field: "changed"}
            with self.assertRaisesRegex(ValueError, "changed"):
                diagnostics.verify_record(modified, row)

    def test_reports_preserve_diagnostic_metadata_for_swe_task_names(self):
        with tempfile.TemporaryDirectory() as directory:
            run = Path(directory) / "run"
            trial = run / "harbor/swe-bench-lite/fixture__trial"
            trial.mkdir(parents=True)
            identity = {"name": "fixture-1", "title": "Fixture behavior", "category": "imports-and-paths",
                        "repo": "fixture/repo", "split": "development", "weakness_tags": ["module-identity"],
                        "evaluation_focus": "Shared module state", "harness_signals": "Source import paths"}
            (trial / "result.json").write_text(json.dumps({"task_name": "swe-bench/swebench-lite__fixture-1",
                "task_checksum": "fixture", "reward_valid": True, "verifier_result": {"rewards": {"reward": 0}}}), encoding="utf-8")
            (run / "manifest.json").write_text(json.dumps({"run_id": "run", "timestamp": "2026-12-11T00:00:00Z",
                "agent": "zuse", "model": {"model": "fixture"}, "comparison_signature": "fixture",
                "benchmarks": [{"name": "swe-bench-lite", "tasks": [identity]}]}), encoding="utf-8")
            summary = generate(run)
            row = summary["tasks"][0]
            for key in diagnostics.METADATA_FIELDS:
                self.assertEqual(row[key], identity[key])
            self.assertEqual(row["failure_class"], "agent")
            self.assertIn("Fixture behavior", (run / "comparison.md").read_text(encoding="utf-8"))
