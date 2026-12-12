"""Derived views of Harbor results. Raw trial files remain the source of truth."""
import json
import re
import xml.etree.ElementTree as ET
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


def display_time(seconds):
    if seconds is None:
        return "unknown"
    minutes, seconds = divmod(round(seconds), 60)
    return f"{minutes}m {seconds:02d}s" if minutes else f"{seconds}s"


def display_number(value):
    return f"{value:,.0f}" if value is not None else "unknown"


def task_name(row):
    return (row.get("task_id") or "unknown").rsplit("/", 1)[-1].removeprefix("swebench-lite__")


def missing_modules(text):
    return sorted(set(re.findall(r"ModuleNotFoundError: No module named ['\"]([^'\"]+)['\"]", text)))


def execution_notes(trial):
    """Report observed errors without guessing their cause or changing the score."""
    modules = set()
    native = trial / "agent/native.jsonl"
    if native.exists():
        with native.open(encoding="utf-8") as stream:
            for line in stream:
                try:
                    message = json.loads(line).get("message", {})
                except ValueError:
                    continue
                if message.get("role") == "toolResult" and message.get("isError"):
                    for part in message.get("content", []):
                        if isinstance(part, dict):
                            modules.update(missing_modules(part.get("text", "")))
    return [f"During execution, Python could not find: {', '.join(sorted(modules))}."] if modules else []


def check_counts(trial):
    ctrf = trial / "verifier/ctrf.json"
    swe = trial / "verifier/report.json"
    try:
        if ctrf.exists():
            tests = read_json(ctrf).get("results", {}).get("tests", [])
            if tests:
                return {"passed": sum(test.get("status") == "passed" for test in tests),
                        "failed": sum(test.get("status") == "failed" for test in tests), "total": len(tests)}
        elif swe.exists():
            passed, failed = set(), set()
            for result in read_json(swe).values():
                for group in result.get("tests_status", {}).values():
                    passed.update(group.get("success", []))
                    failed.update(group.get("failure", []))
            if passed or failed:
                return {"passed": len(passed), "failed": len(failed), "total": len(passed | failed)}
        junit = trial / "verifier/junit.xml"
        if junit.exists():
            tests = ET.parse(junit).getroot().findall(".//testcase")
            if tests:
                failed = sum(test.find("failure") is not None or test.find("error") is not None for test in tests)
                skipped = sum(test.find("skipped") is not None for test in tests)
                return {"passed": len(tests) - failed - skipped, "failed": failed, "total": len(tests)}
    except (ValueError, OSError, AttributeError, ET.ParseError):
        pass
    return None


def explain_failure(reason, timeout, failure_class, checks):
    if timeout:
        limit = re.search(r"after ([\d.]+) seconds", reason)
        return f"The agent ran out of time ({display_time(float(limit[1]))})." if limit else "The agent ran out of time."
    if failure_class == "infrastructure" and re.search(r"\b429\b", reason):
        return "The model provider rejected requests (HTTP 429). No valid task score."
    modules = missing_modules(reason)
    if modules:
        return f"Python could not find {', '.join(modules)} during grading."
    if checks and checks["failed"]:
        return f"{checks['failed']} verification check(s) failed."
    if failure_class in ("configuration", "infrastructure", "benchmark"):
        return f"Evaluation {failure_class} error: {reason.splitlines()[0][:180]}"
    return "The verifier did not pass this task." if reason.startswith("Verifier did not") else reason.splitlines()[0][:180]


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
    reason = None if success else ((result.get("exception_info") or {}).get("exception_message")
        or verifier_reason or ("Verifier did not award a passing reward." if valid else "No valid verifier reward."))
    checks = check_counts(path.parent)
    return {"benchmark": benchmark, "task_id": result.get("task_name"), "task_checksum": result.get("task_checksum"),
        "trial_id": result.get("id"), "success": bool(success), "reward": reward, "rewards": rewards,
        "status": "Passed" if success else "Timed out" if agent_timeout else "Failed" if valid else "No valid score",
        "checks": checks, "execution_notes": execution_notes(path.parent) if not success else [],
        "failure_summary": explain_failure(reason, agent_timeout, failure_class, checks) if not success else None,
        "reward_valid": valid, "execution_time_seconds": duration(result.get("agent_execution")),
        "total_time_seconds": duration({"started_at": result.get("started_at"), "finished_at": result.get("finished_at")}),
        "input_tokens": usage.get("n_input_tokens"), "output_tokens": usage.get("n_output_tokens"),
        "llm_calls": meta.get("llm_calls"), "tool_calls": meta.get("tool_calls"),
        "completed_tool_calls": meta.get("completed_tool_calls"), "failed_tool_calls": meta.get("failed_tool_calls"),
        "rate_limit_wait_ms": meta.get("rate_limit_wait_ms"), "agent_timeout": agent_timeout,
        "http_retries": meta.get("http_retries"), "rate_limit_responses": meta.get("rate_limit_responses"),
        "failure_class": failure_class or (None if success else "agent" if valid else "unknown"),
        "failure_reason": reason,
        "artifacts": {"trial": str(path.parent), "trajectory": str(path.parent / "agent/trajectory.json"),
                      "patch": str(path.parent / "agent/patch.diff") if (path.parent / "agent/patch.diff").exists() else None,
                      "workspace": str(path.parent / "agent/workspace") if (path.parent / "agent/workspace").exists() else None,
                      "verification_logs": str(path.parent / "verifier"),
                      "verification_report": str(verifier_report) if verifier_report.exists() else None}}


def average(rows, key):
    values = [row[key] for row in rows if row.get(key) is not None]
    return {"value": sum(values) / len(values) if values else None, "reported_tasks": len(values)}


def aggregate(rows, expected):
    solved = sum(row["success"] for row in rows)
    valid_rewards = sum(row["reward_valid"] for row in rows)
    invalid_infra = sum(row["failure_class"] in ("infrastructure", "benchmark", "configuration") and not row["reward_valid"] for row in rows)
    completed_tools = sum(row.get("completed_tool_calls") or 0 for row in rows)
    failed_tools = sum(row.get("failed_tool_calls") or 0 for row in rows)
    token_rows = [{**row, "tokens": row["input_tokens"] + row["output_tokens"]
                   if row["input_tokens"] is not None and row["output_tokens"] is not None else None} for row in rows]
    return {"expected_tasks": expected, "completed_tasks": len(rows), "solved_tasks": solved,
        "valid_reward_tasks": valid_rewards,
        "complete": len(rows) == expected, "coverage": len(rows) / expected if expected else None,
        "resolution_rate": solved / expected if expected and valid_rewards else None,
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
        scored = (comparison["compatible"] and summary["complete"] and previous["complete"]
                  and summary["valid_reward_tasks"] == summary["expected_tasks"]
                  and previous["valid_reward_tasks"] == previous["expected_tasks"])
        delta, metric_values = {}, {}
        for metric in ("average_execution_time_seconds", "average_tokens_per_task", "average_llm_calls_per_task"):
            a, b = summary[metric]["value"], previous[metric]["value"]
            delta[metric] = a - b if a is not None and b is not None else None
            metric_values[metric] = {"previous": b, "current": a, "delta": delta[metric]}
        comparison["benchmarks"][name] = {"overlapping_tasks": len(shared),
            "resolution_delta_percentage_points": 100 * (summary["resolution_rate"] - previous["resolution_rate"])
                if scored else None,
            "newly_solved": [key for key in shared if left[key]["reward_valid"] and right[key]["reward_valid"] and left[key]["success"] and not right[key]["success"]],
            "regressed": [key for key in shared if left[key]["reward_valid"] and right[key]["reward_valid"] and not left[key]["success"] and right[key]["success"]],
            "metric_deltas": delta if scored else {},
            "metric_values": metric_values if scored else {},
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
        identities = {item["name"]: item for item in benchmark["tasks"] if "name" in item}
        for row in rows:
            identity = identities.get((row["task_id"] or "").rsplit("/", 1)[-1].removeprefix("swebench-lite__"), {})
            row.update({key: identity[key] for key in ("title", "category", "split", "repo", "weakness_tags",
                                                       "evaluation_focus", "harness_signals") if key in identity})
        tasks.extend(rows)
        groups[name] = aggregate(rows, len(benchmark["tasks"]))
    summary = {"schema_version": 1, "run_id": manifest["run_id"], "timestamp": manifest["timestamp"],
        "agent": manifest["agent"], "model": manifest["model"],
        "comparison_eligible": manifest.get("comparison_eligible", True),
        **{key: manifest.get(key) for key in VERSION_FIELDS},
        "comparison_signature": manifest["comparison_signature"], "benchmarks": groups, "tasks": tasks,
        "comparisons": {}, "complete": bool(groups) and all(group["complete"] for group in groups.values()),
        "score_valid": bool(groups) and all(group["complete"] and group["valid_reward_tasks"] == group["expected_tasks"] for group in groups.values())}
    summary["overall"] = aggregate(tasks, sum(len(b["tasks"]) for b in manifest["benchmarks"]))
    summary["curated_suite"] = manifest.get("curated_suite")
    candidates = []
    for path in run_dir.parent.glob("*/summary.json"):
        if path.parent == run_dir:
            continue
        other = read_summary(path)
        if (summary["comparison_eligible"] and other.get("comparison_eligible", True)
                and other.get("complete") and other.get("agent") == summary["agent"] and compatible(summary, other)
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
    planned = sum(group["expected_tasks"] for group in groups.values())
    solved = sum(row["success"] for row in tasks)
    headline = (f"{'Complete' if summary['complete'] else 'Partial'}: {solved} of {planned} tasks passed."
                if any(row["reward_valid"] for row in tasks) else "No valid score.")
    report = [f"# Evaluation: {manifest.get('label') or manifest['run_id']}", "",
              f"**{headline}** {len(tasks)} task results recorded.", "",
              f"Run: `{manifest['run_id']}`. Date (UTC): {manifest['timestamp']}.",
              f"Model: `{manifest['model']['model']}`. Commit: `{manifest.get('harness_commit') or 'unknown'}`.", "",
              "| Benchmark | Tasks passed | Score | Results recorded |", "|---|---:|---:|---:|"]
    if not summary["comparison_eligible"]:
        report.insert(2, "Integration test with a fake model; excluded from automatic performance comparisons.\n")
    percent = lambda value: f"{100 * value:.1f}%" if value is not None else "unknown"
    for name, group in groups.items():
        passed = f"{group['solved_tasks']}/{group['expected_tasks']}" if group["valid_reward_tasks"] else "ungraded"
        score = percent(group['resolution_rate']) if group['valid_reward_tasks'] else "Unavailable"
        report.append(f"| {name} | {passed} | {score} | {group['completed_tasks']}/{group['expected_tasks']} |")
    if len(groups) > 1:
        group = summary["overall"]
        report.append(f"| **Overall** | {group['solved_tasks']}/{group['expected_tasks']} | {percent(group['resolution_rate'])} | {group['completed_tasks']}/{group['expected_tasks']} |")
    report += ["", "## Task results", "",
               "| Task | Result | Checks passed | Agent time | Tokens | Model calls |",
               "|---|---|---:|---:|---:|---:|"]
    for row in tasks:
        checks = row["checks"]
        checked = f"{checks['passed']}/{checks['total']}" if checks else "unknown"
        tokens = row["input_tokens"] + row["output_tokens"] if row["input_tokens"] is not None and row["output_tokens"] is not None else None
        label = task_name(row) + (f" ({row['title']})" if row.get("title") else "")
        report.append(f"| {label} | {row['status']} | {checked} | {display_time(row['execution_time_seconds'])} | {display_number(tokens)} | {display_number(row['llm_calls'])} |")
    if tasks and all(row["total_time_seconds"] is not None for row in tasks):
        report += ["", f"Total task time including setup and grading: **{display_time(sum(row['total_time_seconds'] for row in tasks))}**."]
    if not summary["complete"]:
        report += ["", "This run is incomplete. Scores count unfinished tasks as unsolved and are provisional."]
    if not summary["score_valid"]:
        report += ["", "Some tasks have no valid grader result. Check the failure details before comparing scores."]
    report += ["", "Tokens include input, output and reused conversation history, including cached input. Unknown usage is shown as unknown.",
               "All metrics and original error details are in [summary.json](summary.json). Checks passed are diagnostic; a task must meet its full passing rule to count as solved."]
    failed = [row for row in tasks if not row["success"]]
    if failed:
        report += ["", "## What went wrong", ""]
        for row in failed:
            report += [f"### {task_name(row)}: {row['status']}", "", row["failure_summary"], ""]
            report += [note + "\n" for note in row["execution_notes"]]
            links = []
            for name, key in (("Agent trajectory", "trajectory"), ("Verification logs", "verification_logs"), ("Generated patch", "patch"), ("Generated files", "workspace")):
                if row["artifacts"].get(key):
                    path = Path(row["artifacts"][key])
                    try:
                        path = path.relative_to(run_dir)
                    except ValueError:
                        pass
                    links.append(f"[{name}](<{path.as_posix()}>)")
            report += ["Details: " + " · ".join(links), ""]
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
    (run_dir / "comparison.md").write_text("\n".join(report) + "\n", encoding="utf-8")
    return summary
