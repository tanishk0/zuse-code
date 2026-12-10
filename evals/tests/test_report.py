import tempfile
import unittest
import json
from pathlib import Path
from zuse_harbor.report import normalize, aggregate, compare, generate
from zuse_harbor.trajectory import convert


class Reports(unittest.TestCase):
    def test_junit_counts_include_failures_errors_and_skips(self):
        from zuse_harbor.report import check_counts
        with tempfile.TemporaryDirectory() as directory:
            trial = Path(directory)
            (trial / "verifier").mkdir()
            (trial / "verifier/junit.xml").write_text('<testsuites><testsuite><testcase/><testcase><failure/></testcase><testcase><error/></testcase><testcase><skipped/></testcase></testsuite></testsuites>')
            self.assertEqual(check_counts(trial), {"passed": 1, "failed": 2, "total": 4})

    def result(self, **changes):
        return {"task_name": "task", "task_checksum": "abc", "reward_valid": True,
                "verifier_result": {"rewards": {"reward": 1}}, **changes}

    def test_ungraded_provider_failure_is_not_a_zero_score_or_regression(self):
        from contextlib import redirect_stdout
        from io import StringIO
        from zuse_harbor.runner import print_summary
        with tempfile.TemporaryDirectory() as directory:
            run = Path(directory) / "throttled"
            trial = run / "harbor/swe/task"
            trial.mkdir(parents=True)
            result = self.result(reward_valid=False, verifier_result=None, exception_info={
                "exception_type": "ZuseInfrastructureError", "exception_message": '429 {"title":"Too Many Requests"}'})
            (trial / "result.json").write_text(json.dumps(result), encoding="utf-8")
            (run / "manifest.json").write_text(json.dumps({"run_id": "throttled", "timestamp": "2026-12-10T00:00:00Z",
                "agent": "zuse", "model": {"model": "fixture"}, "rpm": 30, "comparison_signature": "same",
                "benchmarks": [{"name": "swe", "tasks": [{}]}]}), encoding="utf-8")
            current = generate(run)
            self.assertIsNone(current["benchmarks"]["swe"]["resolution_rate"])
            self.assertFalse(current["score_valid"])
            report = (run / "comparison.md").read_text(encoding="utf-8")
            self.assertIn("**No valid score.**", report)
            self.assertIn("| swe | ungraded | Unavailable |", report)
            output = StringIO()
            with redirect_stdout(output):
                print_summary(current, run)
            self.assertIn("swe: no valid score", output.getvalue())
            self.assertNotIn("0.0%", output.getvalue())
            passed = normalize(self.result(), Path("unused/result.json"), "swe")
            previous = {"run_id": "baseline", "comparison_signature": "same", "tasks": [passed],
                        "benchmarks": {"swe": aggregate([passed], 1)}}
            delta = compare(current, previous)["benchmarks"]["swe"]
            self.assertIsNone(delta["resolution_delta_percentage_points"])
            self.assertEqual(delta["regressed"], [])
            self.assertEqual(delta["metric_deltas"], {})

    def test_timeout_and_infrastructure_have_different_denominators(self):
        path = Path("/unused/result.json")
        passed = normalize(self.result(), path, "swe")
        timeout = normalize(self.result(verifier_result={"rewards": {"reward": 0}},
                            exception_info={"exception_type": "AgentTimeoutError"}), path, "swe")
        infra = normalize(self.result(reward_valid=False,
                          exception_info={"exception_type": "ZuseInfrastructureError"}), path, "swe")
        summary = aggregate([passed, timeout, infra], 4)
        self.assertEqual(summary["resolution_rate"], .25)
        self.assertEqual(summary["resolution_rate_excluding_invalid_infrastructure"], 1 / 3)
        self.assertEqual(summary["timeout_rate"], 1 / 3)
        self.assertIsNone(summary["average_tokens_per_task"]["value"])
        self.assertEqual(summary["coverage"], .75)

    def test_invalid_reward_cannot_pass_and_partial_reward_is_not_success(self):
        self.assertFalse(normalize(self.result(reward_valid=False), Path("x"), "tb")["success"])
        self.assertFalse(normalize(self.result(verifier_result={"rewards": {"reward": .5}}), Path("x"), "tb")["success"])

    def test_incompatible_comparison_is_labeled_and_does_not_claim_score_delta(self):
        task = normalize(self.result(), Path("x"), "tb")
        run = {"run_id": "a", "comparison_signature": "one", "tasks": [task], "benchmarks": {"tb": aggregate([task], 1)}}
        other = {**run, "comparison_signature": "two"}
        comparison = compare(run, other)
        self.assertFalse(comparison["compatible"])
        self.assertIsNone(comparison["benchmarks"]["tb"]["resolution_delta_percentage_points"])

    def test_interrupted_empty_history_still_produces_valid_atif(self):
        with tempfile.TemporaryDirectory() as directory:
            convert(Path(directory), "fixture", "test")
            self.assertTrue((Path(directory) / "trajectory.json").exists())

    def test_unicode_trajectory_survives_harbors_windows_default_decoder(self):
        with tempfile.TemporaryDirectory() as directory:
            logs = Path(directory)
            text = "Verified \U0001f6e0 \u4e2d\u6587"
            (logs / "native.jsonl").write_text(json.dumps({"message": {"role": "user", "content": text}}), encoding="utf-8")
            convert(logs, "fixture", "test")
            decoded = json.loads((logs / "trajectory.json").read_bytes().decode("cp1252"))
            self.assertEqual(decoded["steps"][0]["message"], text)

    def test_verifier_failure_reason_reuses_harbors_ctrf_artifact(self):
        with tempfile.TemporaryDirectory() as directory:
            trial = Path(directory)
            (trial / "verifier").mkdir()
            (trial / "verifier/ctrf.json").write_text(json.dumps({"results": {"tests": [
                {"name": "check_script", "status": "failed", "message": "Assertion failed", "trace": "Missing dependency"}]}}))
            row = normalize(self.result(verifier_result={"rewards": {"reward": 0}}), trial / "result.json", "tb")
            self.assertIn("Missing dependency", row["failure_reason"])
            self.assertEqual(row["failure_class"], "agent")

    def test_readable_report_explains_failures_without_dumping_tracebacks(self):
        with tempfile.TemporaryDirectory() as directory:
            run = Path(directory) / "run"
            trial = run / "harbor/tb/certificate"
            (trial / "verifier").mkdir(parents=True)
            (trial / "agent").mkdir()
            trace = "Traceback (most recent call last):\nModuleNotFoundError: No module named 'cryptography'"
            (trial / "verifier/ctrf.json").write_text(json.dumps({"results": {"tests": [
                {"name": "certificate", "status": "passed"},
                {"name": "script", "status": "failed", "trace": trace}]}}), encoding="utf-8")
            (trial / "agent/native.jsonl").write_text(json.dumps({"message": {"role": "toolResult", "isError": True,
                "content": [{"type": "text", "text": "ModuleNotFoundError: No module named 'mpmath'"}]}}), encoding="utf-8")
            (trial / "result.json").write_text(json.dumps(self.result(task_name="certificate",
                verifier_result={"rewards": {"reward": 0}})), encoding="utf-8")
            (run / "manifest.json").write_text(json.dumps({"run_id": "run", "label": "first-check",
                "timestamp": "2026-12-10T00:00:00Z", "agent": "zuse", "model": {"model": "fixture"},
                "rpm": 30, "comparison_signature": "fixture", "benchmarks": [{"name": "tb", "tasks": [{}]}]}), encoding="utf-8")
            summary = generate(run)
            row = summary["tasks"][0]
            self.assertEqual(row["checks"], {"passed": 1, "failed": 1, "total": 2})
            self.assertEqual(row["failure_summary"], "Python could not find cryptography during grading.")
            self.assertEqual(row["execution_notes"], ["During execution, Python could not find: mpmath."])
            self.assertIn(trace, row["failure_reason"])
            self.assertEqual(row["failure_class"], "agent")
            report = (run / "comparison.md").read_text(encoding="utf-8")
            self.assertIn("Complete: 0 of 1 tasks passed.", report)
            self.assertIn("| certificate | Failed | 1/2 | unknown | unknown | unknown |", report)
            self.assertIn(row["failure_summary"], report)
            self.assertNotIn("Traceback", report)
            self.assertIn("[Verification logs](<harbor/tb/certificate/verifier>)", report)
            timed_out = normalize(self.result(exception_info={"exception_type": "AgentTimeoutError",
                "exception_message": "Agent execution timed out after 300.0 seconds"},
                verifier_result={"rewards": {"reward": 0}}), trial / "result.json", "tb")
            self.assertEqual(timed_out["failure_summary"], "The agent ran out of time (5m 00s).")

    def test_saved_runs_automatically_compare_baseline_and_previous(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            def make_run(name, timestamp, outcomes, eligible=True):
                run = root / name
                run.mkdir()
                manifest = {"run_id": name, "timestamp": timestamp, "agent": "zuse", "model": {"model": "fixture"}, "comparison_eligible": eligible,
                    "label": name, "harness_commit": "a" * 40 if name == "baseline" else "b" * 40,
                    "source_hash": "original-source" if name == "baseline" else "changed-source", "dirty": False,
                    "rpm": 30, "comparison_signature": "same-tasks-and-limits", "benchmarks": [{"name": "tb", "tasks": [{}, {}]}]}
                (run / "manifest.json").write_text(json.dumps(manifest))
                for task, passed in outcomes.items():
                    path = run / "harbor" / "tb" / task
                    path.mkdir(parents=True)
                    result = self.result(task_name=task, task_checksum=task, verifier_result={"rewards": {"reward": int(passed)}},
                        agent_result={"n_input_tokens": 100 if name == "baseline" else 80, "n_output_tokens": 20 if name == "baseline" else 10,
                                      "metadata": {"llm_calls": 2 if name == "baseline" else 1}})
                    (path / "result.json").write_text(json.dumps(result))
                return run
            fake = make_run("fake-model", "2026-12-09T00:00:00Z", {"a": False, "b": False}, eligible=False)
            self.assertEqual(generate(fake)["comparisons"], {})
            baseline = make_run("baseline", "2026-12-10T00:00:00Z", {"a": True, "b": False})
            generate(baseline)
            # Older saved summaries have results but keep commit/hash metadata only in manifest.json.
            legacy = json.loads((baseline / "summary.json").read_text(encoding="utf-8"))
            for key in ("label", "harness_commit", "source_hash"):
                legacy.pop(key)
            (baseline / "summary.json").write_text(json.dumps(legacy), encoding="utf-8")
            experiment = make_run("experiment", "2026-12-20T00:00:00Z", {"a": False, "b": True})
            report = generate(experiment)
            self.assertEqual(report["comparisons"]["baseline"]["run_id"], "baseline")
            self.assertEqual(report["comparisons"]["previous"]["benchmarks"]["tb"]["regressed"], ["a"])
            self.assertEqual(report["comparisons"]["baseline"]["benchmarks"]["tb"]["newly_solved"], ["b"])
            self.assertEqual(report["comparisons"]["baseline"]["benchmarks"]["tb"]["resolution_delta_percentage_points"], 0)
            self.assertTrue(report["comparisons"]["baseline"]["compatible"])
            self.assertTrue(report["comparisons"]["baseline"]["source_changed"])
            self.assertEqual(report["comparisons"]["baseline"]["harness_commit"], "a" * 40)
            self.assertEqual(report["source_hash"], "changed-source")
            self.assertEqual(report["comparisons"]["baseline"]["benchmarks"]["tb"]["metric_deltas"]["average_tokens_per_task"], -30)
            self.assertIn("| Tokens per task | 120.00 | 90.00 | -30.00 |", (experiment / "comparison.md").read_text(encoding="utf-8"))
            self.assertFalse((baseline / "source").exists())
            self.assertFalse((experiment / "source").exists())
            self.assertFalse((experiment / "checksums.json").exists())
            # Reading an old run again after ten days must not label a future run as its previous experiment.
            self.assertEqual(generate(baseline)["comparisons"], {})


if __name__ == "__main__":
    unittest.main()
