"""Derived views of Harbor results. Raw trial files remain the source of truth."""
import hashlib
import json
from collections import defaultdict
from datetime import datetime
from pathlib import Path

VERSION_FIELDS = ("label", "harness_commit", "zuse_commit", "source_hash", "dirty", "prompt_version")


def read_json(path):
    return json.loads(Path(path).read_text(encoding="utf-8"))


def read_summary(path):
    summary = read_json(path)
    # Older reports kept version metadata only in the manifest. No source archive is needed.
    manifest_path = Path(path).parent / "manifest.json"
    if manifest_path.exists():
        manifest = read_json(manifest_path)
        for key in VERSION_FIELDS:
            if summary.get(key) is None:
                summary[key] = manifest.get(key)
    return summary


def duration(timing):
    if not timing or not timing.get("started_at") or not timing.get("finished_at"):
        return None
    return (datetime.fromisoformat(timing["finished_at"]) - datetime.fromisoformat(timing["started_at"])).total_seconds()


def classify(result):
    error = result.get("exception_info") or {}
    name = error.get("exception_type", "")
    if not name:
        return None
    policy = error.get("policy", {})
    if name == "AgentTimeoutError":
        return "agent"
    if name in ("ZuseConfigurationError", "AgentAuthenticationError", "AuthenticationError", "ModelNotFoundError"):
        return "configuration"
    if name.startswith(("Verifier", "Reward", "AddTests", "DownloadVerifier")):
        return "benchmark"
    if name == "ZuseAgentError":
        return "agent"
    if name in ("ZuseInfrastructureError", "UnicodeDecodeError") or (policy.get("has_valid_reward") is False and policy.get("should_retry")):
        return "infrastructure"
    return "unknown"


def normalize(result, path, benchmark, reward_key="reward", pass_reward=1):
    usage = result.get("agent_result") or {}
    meta = usage.get("metadata") or {}
    rewards = (result.get("verifier_result") or {}).get("rewards") or {}
    valid = result.get("reward_valid", False)
    # There is no universal "reward > 0 means solved" rule.
    reward = rewards.get(reward_key) if valid else None
    failure_class = classify(result)
    success = valid and reward is not None and reward >= pass_reward
    agent_timeout = (result.get("exception_info") or {}).get("exception_type") == "AgentTimeoutError"
    verifier_report = path.parent / "verifier/ctrf.json"
    failed_tests = []
    if verifier_report.exists():
        try:
            failed_tests = [test for test in read_json(verifier_report).get("results", {}).get("tests", []) if test.get("status") == "failed"]
        except (ValueError, OSError):
            pass  # Raw verifier artifacts remain available even if an optional CTRF report is malformed.
    verifier_reason = "; ".join(f"{test.get('name', 'test')}: {test.get('trace') or test.get('message', 'failed')}" for test in failed_tests)[:2000]
    return {"benchmark": benchmark, "task_id": result.get("task_name"), "task_checksum": result.get("task_checksum"),
        "trial_id": result.get("id"), "success": bool(success), "reward": reward, "rewards": rewards,
        "reward_valid": valid, "execution_time_seconds": duration(result.get("agent_execution")),
        "total_time_seconds": duration({"started_at": result.get("started_at"), "finished_at": result.get("finished_at")}),
        "input_tokens": usage.get("n_input_tokens"), "output_tokens": usage.get("n_output_tokens"),
        "llm_calls": meta.get("llm_calls"), "tool_calls": meta.get("tool_calls"),
        "completed_tool_calls": meta.get("completed_tool_calls"), "failed_tool_calls": meta.get("failed_tool_calls"),
        "rate_limit_wait_ms": meta.get("rate_limit_wait_ms"), "agent_timeout": agent_timeout,
        "failure_class": failure_class or (None if success else "agent" if valid else "unknown"),
        "failure_reason": None if success else ((result.get("exception_info") or {}).get("exception_message")
            or verifier_reason or ("Verifier did not award a passing reward." if valid else "No valid verifier reward.")),
        "artifacts": {"trial": str(path.parent), "trajectory": str(path.parent / "agent/trajectory.json"),
                      "patch": str(path.parent / "agent/patch.diff") if (path.parent / "agent/patch.diff").exists() else None,
                      "verification_logs": str(path.parent / "verifier"),
                      "verification_report": str(verifier_report) if verifier_report.exists() else None}}


def average(rows, key):
    values = [row[key] for row in rows if row.get(key) is not None]
    return {"value": sum(values) / len(values) if values else None, "reported_tasks": len(values)}


def aggregate(rows, expected):
    solved = sum(row["success"] for row in rows)
    invalid_infra = sum(row["failure_class"] in ("infrastructure", "benchmark", "configuration") and not row["reward_valid"] for row in rows)
    completed_tools = sum(row.get("completed_tool_calls") or 0 for row in rows)
    failed_tools = sum(row.get("failed_tool_calls") or 0 for row in rows)
    token_rows = [{**row, "tokens": row["input_tokens"] + row["output_tokens"]
                   if row["input_tokens"] is not None and row["output_tokens"] is not None else None} for row in rows]
    return {"expected_tasks": expected, "completed_tasks": len(rows), "solved_tasks": solved,
        "valid_reward_tasks": sum(row["reward_valid"] for row in rows),
        "complete": len(rows) == expected, "coverage": len(rows) / expected if expected else None,
        "resolution_rate": solved / expected if expected else None,
        "resolution_rate_excluding_invalid_infrastructure": solved / (expected - invalid_infra) if expected > invalid_infra else None,
        "invalid_infrastructure_tasks": invalid_infra, "average_reward": average(rows, "reward"),
        "average_execution_time_seconds": average(rows, "execution_time_seconds"),
        "average_tokens_per_task": average(token_rows, "tokens"), "average_llm_calls_per_task": average(rows, "llm_calls"),
        "tool_failure_rate": failed_tools / completed_tools if completed_tools else None,
        "tool_metric_coverage": sum(row.get("completed_tool_calls") is not None for row in rows),
        "timeout_rate": sum(row["agent_timeout"] for row in rows) / len(rows) if rows else None,
        "failures_by_class": {name: sum(row["failure_class"] == name for row in rows)
                              for name in ("agent", "infrastructure", "benchmark", "configuration", "unknown")}}


def compatible(current, other):
    return current.get("comparison_signature") == other.get("comparison_signature")


def compare(current, other):
    left_hash, right_hash = current.get("source_hash"), other.get("source_hash")
    comparison = {"run_id": other["run_id"], "timestamp": other.get("timestamp"), "label": other.get("label"),
        "harness_commit": other.get("harness_commit"), "source_hash": right_hash,
        "source_changed": left_hash != right_hash if left_hash and right_hash else None,
        "compatible": compatible(current, other), "benchmarks": {}}
    for name, summary in current["benchmarks"].items():
        previous = other["benchmarks"].get(name)
        left = {row["task_id"]: row for row in current["tasks"] if row["benchmark"] == name}
        right = {row["task_id"]: row for row in other["tasks"] if row["benchmark"] == name}
        shared = sorted(left.keys() & right.keys())
        shared = [key for key in shared if left[key]["task_checksum"] == right[key]["task_checksum"]]
        if not previous:
            continue
        delta, metric_values = {}, {}
        for metric in ("average_execution_time_seconds", "average_tokens_per_task", "average_llm_calls_per_task"):
            a, b = summary[metric]["value"], previous[metric]["value"]
            delta[metric] = a - b if a is not None and b is not None else None
            metric_values[metric] = {"previous": b, "current": a, "delta": delta[metric]}
        comparison["benchmarks"][name] = {"overlapping_tasks": len(shared),
            "resolution_delta_percentage_points": 100 * (summary["resolution_rate"] - previous["resolution_rate"])
                if comparison["compatible"] and summary["complete"] and previous["complete"] else None,
            "newly_solved": [key for key in shared if left[key]["success"] and not right[key]["success"]],
            "regressed": [key for key in shared if not left[key]["success"] and right[key]["success"]],
            "metric_deltas": delta if comparison["compatible"] else {},
            "metric_values": metric_values if comparison["compatible"] else {},
            "note": "Matched task checksums; incomplete runs are provisional."}
    return comparison


def generate(run_dir: Path):
    manifest = read_json(run_dir / "manifest.json")
    tasks, groups = [], {}
    for benchmark in manifest["benchmarks"]:
        name = benchmark["name"]
        rows = []
        for path in sorted((run_dir / "harbor" / name).glob("*/result.json")):
            result = read_json(path)
            if (result.get("exception_info") or {}).get("exception_type") != "CancelledError":
                rows.append(normalize(result, path, name, benchmark.get("reward_key", "reward"), benchmark.get("pass_reward", 1)))
        tasks.extend(rows)
        groups[name] = aggregate(rows, len(benchmark["tasks"]))
    summary = {"schema_version": 1, "run_id": manifest["run_id"], "timestamp": manifest["timestamp"],
        "agent": manifest["agent"], "model": manifest["model"],
        **{key: manifest.get(key) for key in VERSION_FIELDS},
        "comparison_signature": manifest["comparison_signature"], "benchmarks": groups, "tasks": tasks,
        "comparisons": {}, "complete": bool(groups) and all(group["complete"] for group in groups.values()),
        "score_valid": bool(groups) and all(group["complete"] and group["valid_reward_tasks"] == group["expected_tasks"] for group in groups.values())}
    candidates = []
    for path in run_dir.parent.glob("*/summary.json"):
        if path.parent == run_dir:
            continue
        other = read_summary(path)
        if (other.get("complete") and other.get("agent") == summary["agent"] and compatible(summary, other)
                and datetime.fromisoformat(other["timestamp"]) < datetime.fromisoformat(summary["timestamp"])):
            candidates.append(other)
    candidates.sort(key=lambda item: datetime.fromisoformat(item["timestamp"]))
    baseline_id = manifest.get("baseline_id")
    if baseline_id:
        baseline = read_summary(run_dir.parent / baseline_id / "summary.json")
        summary["comparisons"]["baseline"] = compare(summary, baseline)
    else:
        baselines = [item for item in candidates if item.get("score_valid", all(row["reward_valid"] for row in item.get("tasks", [])))]
        if baselines:
            summary["comparisons"]["baseline"] = compare(summary, baselines[0])
    if candidates:
        summary["comparisons"]["previous"] = compare(summary, candidates[-1])
    (run_dir / "summary.json").write_text(json.dumps(summary, indent=2), encoding="utf-8")
    report = [f"# Evaluation {manifest['run_id']}", "", f"Label: {manifest.get('label') or 'unlabeled'}. Timestamp: {manifest['timestamp']}.",
              f"Model: `{manifest['model']['model']}`. Concurrency: 1. RPM: {manifest['rpm']}.",
              f"Commit: `{manifest.get('harness_commit') or 'unknown'}`. Uncommitted changes: {manifest.get('dirty', 'unknown')}.", "",
              "| Benchmark | Solved / planned | Resolution | Coverage | Infra-invalid |", "|---|---:|---:|---:|---:|"]
    percent = lambda value: f"{100 * value:.1f}%" if value is not None else "unknown"
    for name, group in groups.items():
        report.append(f"| {name} | {group['solved_tasks']}/{group['expected_tasks']} | {percent(group['resolution_rate'])} | {percent(group['coverage'])} | {group['invalid_infrastructure_tasks']} |")
    report += ["", "Partial runs show a provisional lower bound against the planned task set. Agent timeouts remain failures.",
               "Missing usage is null, never zero. JSON includes telemetry coverage and separate failure classes."]
    for label, comparison in summary["comparisons"].items():
        report += ["", f"## Compared with {label}: {comparison['run_id']}", "",
                   f"Timestamp: {comparison['timestamp'] or 'unknown'}. Commit: `{comparison['harness_commit'] or 'unknown'}`.",
                   f"Source version changed: {comparison['source_changed']}. Compatible configuration/task set: {comparison['compatible']}."]
        for name, values in comparison["benchmarks"].items():
            report += ["", f"### {name}", "", f"Resolution change (percentage points): {values['resolution_delta_percentage_points']}.",
                       f"Matching tasks: {values['overlapping_tasks']}.", f"Newly solved: {', '.join(values['newly_solved']) or 'none'}.",
                       f"Regressed: {', '.join(values['regressed']) or 'none'}."]
            if values["metric_values"]:
                report += ["", "| Metric | Previous | Current | Change |", "|---|---:|---:|---:|"]
                names = {"average_execution_time_seconds": "Execution time (s)", "average_tokens_per_task": "Tokens per task",
                         "average_llm_calls_per_task": "LLM calls per task"}
                number = lambda value: f"{value:.2f}" if value is not None else "unknown"
                for metric, measurements in values["metric_values"].items():
                    report.append(f"| {names[metric]} | {number(measurements['previous'])} | {number(measurements['current'])} | {number(measurements['delta'])} |")
    if not summary["comparisons"]:
        report += ["", "No previous compatible completed experiment; this run can establish the baseline."]
    report += ["", "## Failures", ""]
    for row in tasks:
        if not row["success"]:
            reason = str(row["failure_reason"]).replace("\n", " ").replace("`", "'")
            report.append(f"- {row['benchmark']}/{row['task_id']}: {row['failure_class']} — {reason}")
    (run_dir / "comparison.md").write_text("\n".join(report) + "\n", encoding="utf-8")
    checksums = {}
    for path in sorted(run_dir.rglob("*")):
        if path.is_file() and path.name != "checksums.json":
            digest = hashlib.sha256()
            with path.open("rb") as stream:
                for chunk in iter(lambda: stream.read(1024 * 1024), b""):
                    digest.update(chunk)
            checksums[path.relative_to(run_dir).as_posix()] = digest.hexdigest()
    (run_dir / "checksums.json").write_text(json.dumps(checksums, indent=2), encoding="utf-8")
    return summary
