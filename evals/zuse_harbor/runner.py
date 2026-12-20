"""One experiment, one task at a time; Harbor owns trials, verifiers and resume state."""
import argparse
import asyncio
import hashlib
import importlib.metadata
import json
import math
import os
import re
import shutil
import subprocess
import sys
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4

from dotenv import load_dotenv
from filelock import FileLock

from .report import classify, generate, read_json, display_time, display_number, task_name
from .runtime import ROOT, CACHE, prepare_runtime, sha256
from .observability import DATASETS, check_connection, create_tracker

RUNS = ROOT / "evals/runs"
SUITES = ROOT / "evals/configs"


def positive_integer(value):
    parsed = int(value)
    if parsed < 1:
        raise argparse.ArgumentTypeError("Expected an integer of at least 1.")
    return parsed


def interval_seconds(value):
    parsed = float(value)
    if not math.isfinite(parsed) or parsed < 0:
        raise argparse.ArgumentTypeError("Batch interval must be a finite, non-negative number of seconds.")
    return parsed


class TaskBatchPacer:
    """Pause before each new batch; shared across this invocation's Harbor jobs."""

    def __init__(self, size, interval):
        self.size = size
        self.interval = interval
        self.started = 0

    async def before_trial(self, _event):
        # Harbor awaits START hooks while holding its single trial permit, before
        # environment setup and the agent deadline. No trailing pause is needed.
        if self.started and self.started % self.size == 0 and self.interval:
            print(f"Completed {self.started} tasks; pausing {self.interval:g}s before the next batch.", flush=True)
            await asyncio.sleep(self.interval)
        self.started += 1


def digest_tree(root):
    hashes = {p.relative_to(root).as_posix(): sha256(p) for p in sorted(root.rglob("*")) if p.is_file()}
    return hashlib.sha256(json.dumps(hashes, sort_keys=True).encode()).hexdigest()


def git(*args):
    return subprocess.check_output(["git", *args], cwd=ROOT).decode("utf-8")


def current_source_hash(overrides=None):
    hashes = {relative: sha256(ROOT / relative) for relative in git("ls-files", "--cached", "--others", "--exclude-standard").splitlines()
              if (ROOT / relative).is_file() and not relative.startswith("evals/runs/")}
    if overrides:
        hashes.update(overrides)
    return hashlib.sha256(json.dumps(hashes, sort_keys=True).encode()).hexdigest()


def matches_source(manifest):
    if current_source_hash() == manifest["source_hash"]:
        return True
    # Pre-retry manifests hashed the whole checkout, including documentation.
    # Reconstruct only the three files changed by this CLI upgrade. Every other
    # byte (including any uncommitted agent changes) must still match.
    if manifest.get("supports_retry_failed"):
        return False
    commit = manifest.get("harness_commit", "")
    if not re.fullmatch("[0-9a-f]{40}", commit):
        return False
    overrides = {}
    for path in ("evals/zuse_harbor/runner.py", "evals/tests/test_runner.py", "evals/README.md"):
        data = subprocess.check_output(["git", "show", f"{commit}:{path}"], cwd=ROOT)
        if path.endswith(".md") and b"\r\n" in (ROOT / path).read_bytes():
            data = data.replace(b"\r\n", b"\n").replace(b"\n", b"\r\n")
        overrides[path] = hashlib.sha256(data).hexdigest()
    return current_source_hash(overrides) == manifest["source_hash"]


def model_settings():
    if not (ROOT / "node_modules/tsx").is_dir():
        raise ValueError("Missing tsx. Run npm ci from the repository root, including dev dependencies.")
    if not os.environ.get("ZUSE_MODEL", "").strip():
        raise ValueError("Set ZUSE_MODEL in the repository .env or your environment.")
    code = "import { loadModelSettings } from './src/config.ts'; console.log(JSON.stringify(loadModelSettings()));"
    return json.loads(subprocess.check_output([shutil.which("node"), "--import", "tsx", "--input-type=module", "-e", code], cwd=ROOT))


def require_docker():
    try:
        engine = subprocess.check_output(["docker", "info", "--format", "{{.OSType}}"], stderr=subprocess.STDOUT).decode().strip()
    except (OSError, subprocess.CalledProcessError) as error:
        raise ValueError("Docker is unavailable. Start Docker Desktop's Linux engine and retry.") from error
    if engine != "linux":
        raise ValueError("Evaluations require Docker's Linux container engine.")


def print_summary(summary, run_dir):
    print(f"\nRun {summary['run_id']} ({'complete' if summary['complete'] else 'partial'})")
    if not summary.get("comparison_eligible", True):
        print("Integration test with a fake model; excluded from performance comparisons.")
    if len(summary["benchmarks"]) > 1:
        group = summary["overall"]
        score = f"{group['solved_tasks']}/{group['expected_tasks']} passed ({group['resolution_rate']:.1%})" if group["resolution_rate"] is not None else "no valid score"
        print(f"Overall: {score}")
    for name, group in summary["benchmarks"].items():
        rate = group["resolution_rate"]
        score = f"{group['solved_tasks']}/{group['expected_tasks']} passed ({rate:.1%})" if rate is not None else "no valid score"
        print(f"{name}: {score}; {group['completed_tasks']}/{group['expected_tasks']} results recorded")
        print(f"  Per task: {display_time(group['average_execution_time_seconds']['value'])}; "
              f"{display_number(group['average_tokens_per_task']['value'])} tokens; "
              f"{display_number(group['average_llm_calls_per_task']['value'])} model calls")
    for row in summary["tasks"]:
        if not row["success"]:
            print(f"  {task_name(row)}: {row['status']} - {row['failure_summary']}")
            for note in row["execution_notes"]:
                print(f"    {note}")
    print(f"Readable report: {run_dir / 'comparison.md'}\nFull metrics (JSON): {run_dir / 'summary.json'}")


def validate_run_id(run_id):
    if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,120}", run_id):
        raise ValueError("Invalid run ID.")
    return RUNS / run_id


async def new_run(args):
    from harbor.models.job.config import DatasetConfig
    from harbor.models.trial.config import TaskConfig
    from harbor.tasks.client import TaskClient

    suite_path = SUITES / f"{args.suite}.json"
    suite = read_json(suite_path)
    curated = any(item.get("adapter") == "curated-v1" for item in suite["benchmarks"])
    curated_rows = {}
    if curated:
        from .curated import CATALOG, load_catalog
        curated_rows = {row["id"]: row for row in load_catalog()["tasks"]}
    if args.baseline and not (validate_run_id(args.baseline) / "summary.json").exists():
        raise ValueError("Baseline does not have a summary.json.")
    if not 1 <= args.rpm < 40:
        raise ValueError("RPM must be 1–39; the NVIDIA key cap is 40. Default: 30.")
    model = model_settings() if args.agent == "zuse" else {"model": args.agent}
    if args.agent == "zuse" and not os.environ.get("ZUSE_API_KEY", "").strip():
        raise ValueError("Set ZUSE_API_KEY before starting an evaluation.")
    runtime = prepare_runtime() if args.agent == "zuse" else None
    run_id = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%SZ") + "-" + uuid4().hex[:8]
    run_dir = validate_run_id(run_id)
    run_dir.mkdir(parents=True)
    if runtime:
        # Share the content-addressed executable archive; retain only its small metadata per run.
        shutil.copyfile(runtime.with_suffix(".json"), run_dir / "runtime.json")
    manifest = {"schema_version": 1, "status": "preparing", "run_id": run_id, "timestamp": datetime.now(timezone.utc).isoformat(),
        "label": args.label, "baseline_id": args.baseline, "model": model, "agent": args.agent,
        "comparison_eligible": os.environ.get("ZUSE_EVAL_INTEGRATION_TEST") != "1",
        "prompt_version": re.search(r'export const AGENT_PROMPT_VERSION = "([^"]+)"', (ROOT / "src/agent.ts").read_text(encoding="utf-8"))[1],
        "agent_configuration": {"thinking_level": "off", "reasoning": False,
            "session_retries": False, "sdk_retries": 2, "sampling": "provider defaults", "pi_version": "1.8.0"},
        "rpm": args.rpm, "provider_rpm_cap": 40,
        "harness_commit": git("rev-parse", "HEAD").strip(), "zuse_commit": git("rev-parse", "HEAD").strip(),
        "dirty": bool(git("status", "--porcelain")), "harbor_version": importlib.metadata.version("harbor"),
        "controller": {"python": sys.version, "platform": sys.platform, "python_utf8_mode": sys.flags.utf8_mode},
        "execution_limits": {"concurrency": 1, "samples": 1, "retries": 0,
                             "batch_size": args.batch_size, "batch_interval_seconds": args.batch_interval,
                             "task_limits": "benchmark defaults", "agent_timeout_seconds": suite.get("agent_timeout_seconds"),
                             "swe_python_environment": "testbed" if any(b.get("adapter") == "swebench-lite" for b in suite["benchmarks"]) else None,
                             "shell_tools": ["exec_command", "write_stdin"], "shell_sessions": 3,
                             "shell_output_chars": 16000, "non_git_workspace_archive_bytes": 128 * 1024 * 1024,
                             "process_policy": "reap rollout processes before verifier; original image services retained"},
        "suite": suite, "benchmarks": [], "runtime": str(runtime) if runtime else None,
        "runtime_sha256": sha256(runtime) if runtime else None}
    # Comparisons need results and version identifiers, not a copy of the project.
    manifest["source_hash"] = current_source_hash()
    manifest["supports_retry_failed"] = True
    manifest["source_retention"] = "metadata-only"
    if curated:
        manifest["curated_suite"] = {"name": "Zuse Eval v1", "catalog_sha256": sha256(CATALOG)}
    (run_dir / "manifest.json").write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    print(f"Preparing experiment: {run_id}", flush=True)
    for benchmark in suite["benchmarks"]:
        name = benchmark["name"]
        if not re.fullmatch(r"[a-z0-9-]+", name):
            raise ValueError("Benchmark names must be lowercase names without path separators.")
        dataset = dict(benchmark["dataset"])
        diagnostic_rows, diagnostic_catalog = {}, None
        if benchmark.get("task_catalog"):
            from .diagnostics import load_catalog
            diagnostic_catalog, catalog_path = load_catalog(benchmark["task_catalog"], benchmark.get("task_ids"))
            diagnostic_rows = {row["id"]: row for row in diagnostic_catalog["tasks"]}
        if benchmark.get("adapter") == "swebench-lite":
            from .swebench_lite import prepare_lite
            options = {"catalog": diagnostic_catalog} if diagnostic_catalog else {}
            dataset["path"] = prepare_lite(benchmark.get("task_ids"), args.limit, **options)
            ids = benchmark.get("task_ids")
            dataset["task_names"] = sorted(ids)[:args.limit] if ids and args.limit else ids
        elif benchmark.get("adapter") == "curated-v1":
            from .curated import prepare_curated
            dataset["path"], dataset["task_names"] = await prepare_curated(name, suite.get("smoke", False), args.limit)
        if "path" in dataset:
            dataset["path"] = ROOT / dataset["path"]
        if args.limit:
            dataset["n_tasks"] = args.limit
        selection = DatasetConfig.model_validate(dataset)
        task_configs = await selection.get_task_configs()
        download = await TaskClient().download_tasks([task.get_task_id() for task in task_configs])
        frozen_tasks, identities = [], []
        for task_config, fetched in zip(task_configs, download.results, strict=True):
            task_name = task_config.get_task_id().get_name().split("/")[-1]
            target = run_dir / "tasks" / name / task_name
            shutil.copytree(fetched.path, target)
            version = None
            if benchmark.get("adapter") == "swebench-lite":
                from .swebench_lite import pin_pytest_verifier
                version = pin_pytest_verifier(target)
            # Task trees remain on the controller; Harbor only builds environment/ and uploads tests after rollout.
            if (target / "environment" / "solution").exists() or (target / "environment" / "tests").exists():
                raise ValueError(f"Refusing task with hidden assets in image build context: {task_name}")
            frozen_tasks.append(TaskConfig(path=target, source=name).model_dump(mode="json"))
            identities.append({"name": task_name, "origin": task_config.model_dump(mode="json"),
                "source_digest": digest_tree(target), "resolved_git_commit": fetched.resolved_git_commit_id,
                "package_content_hash": fetched.content_hash})
            if version:
                identities[-1]["verifier_pytest_version"] = version
            row = curated_rows.get(f"{name}/{task_name}")
            if row:
                identities[-1].update({key: row[key] for key in ("title", "category", "split")})
            if task_name in diagnostic_rows:
                from .diagnostics import METADATA_FIELDS
                row = diagnostic_rows[task_name]
                identities[-1].update({key: row[key] for key in METADATA_FIELDS})
            provenance = target / "zuse-provenance.json"
            if provenance.exists():
                saved = read_json(provenance)
                identities[-1]["upstream"] = {key: saved[key] for key in ("dataset", "dataset_ref", "upstream_name", "upstream_content_hash")}
        if not frozen_tasks:
            raise ValueError(f"No tasks selected for {name}.")
        entry = {"name": name, "tasks": identities, "resolved_dataset": selection.model_dump(mode="json"),
                 "reward_key": benchmark.get("reward_key", "reward"), "pass_reward": benchmark.get("pass_reward", 1)}
        if diagnostic_catalog:
            entry["task_catalog"] = {"name": diagnostic_catalog["name"], "sha256": sha256(catalog_path),
                                     "validation_status": diagnostic_catalog["validation_status"]}
        manifest["benchmarks"].append(entry)
        config = {"schema_version": 2, "job_name": name, "jobs_dir": str(run_dir / "harbor"),
            "n_samples": 1, "n_concurrent_trials": 1, "quiet": True, "retry": {"max_retries": 0},
            "environment": {"type": "docker", "delete": True}, "tasks": frozen_tasks,
            "override_error_policy": {
                "UnicodeDecodeError": {"should_retry": True, "should_grade": False, "has_valid_reward": False},
                "ZuseInfrastructureError": {"should_retry": True, "should_grade": False, "has_valid_reward": False},
                "ZuseConfigurationError": {"should_retry": False, "should_grade": False, "has_valid_reward": False},
                "ZuseAgentError": {"should_retry": False, "should_grade": True, "has_valid_reward": True}},
            "agents": [{"name": args.agent}] if args.agent != "zuse" else [{
                "import_path": "zuse_harbor.agent:ZuseAgent", "model_name": model["model"], "skip_model_parsing": True,
                "kwargs": {"runtime": str(runtime), "runtime_sha256": manifest["runtime_sha256"],
                    "limiter": str(CACHE / ("provider-" + hashlib.sha256((model["baseUrl"] + os.environ["ZUSE_API_KEY"]).encode()).hexdigest()[:24] + ".json")),
                    "rpm": args.rpm, "version": manifest["source_hash"], "require_shallow_git": benchmark.get("adapter") == "swebench-lite",
                    "capture_workspace_diff": benchmark.get("adapter") == "curated-v1",
                    "python_environment": "testbed" if benchmark.get("adapter") == "swebench-lite" else None}}]}
        if suite.get("agent_timeout_seconds"):
            config["agents"][0]["override_timeout_sec"] = suite["agent_timeout_seconds"]
        (run_dir / f"{name}.config.json").write_text(json.dumps(config, indent=2), encoding="utf-8")
        entry["config_sha256"] = sha256(run_dir / f"{name}.config.json")
    signature = {"benchmarks": [{"name": item["name"], "tasks": item["tasks"], "reward_key": item["reward_key"],
                                  "pass_reward": item["pass_reward"]} for item in manifest["benchmarks"]],
                 "limits": manifest["execution_limits"], "rpm": args.rpm}
    # Local absolute paths and remote cache paths are provenance, not task identity.
    for item in signature["benchmarks"]:
        item["tasks"] = [{"name": task["name"], "source_digest": task["source_digest"]} for task in item["tasks"]]
    manifest["comparison_signature"] = hashlib.sha256(json.dumps(signature, sort_keys=True).encode()).hexdigest()
    manifest["status"] = "ready"
    (run_dir / "manifest.json").write_text(json.dumps(manifest, indent=2), encoding="utf-8")
    print(f"Created experiment: {run_id}", flush=True)
    await execute_run(run_dir)


def failed_trials(run_dir, benchmarks, limit=None):
    candidates = []
    for benchmark in benchmarks:
        name = benchmark["name"]
        for path in (run_dir / "harbor" / name).glob("*/result.json"):
            result = read_json(path)
            if not result.get("reward_valid") and classify(result) == "infrastructure":
                candidates.append((result.get("finished_at") or "", path.parent))
    return [trial for _, trial in sorted(candidates)[:limit]]


@contextmanager
def archive_failures(run_dir, trials):
    """Keep one live result per task. Restore retries that never finished."""
    moved = {}
    try:
        for trial in trials:
            task = Path(read_json(trial / "config.json")["task"]["path"])
            if task in moved:
                raise ValueError(f"Multiple failed trials for {task}")
            archive = run_dir / "failed-attempts" / trial.parent.name / f"{trial.name}-{uuid4().hex[:8]}"
            archive.parent.mkdir(parents=True, exist_ok=True)
            trial.rename(archive)
            moved[task] = (trial, archive)
        yield moved.keys()
    finally:
        if moved:
            job_dir = next(iter(moved.values()))[0].parent
            for result in job_dir.glob("*/result.json"):
                config = result.parent / "config.json"
                if config.exists():
                    task = Path(read_json(config)["task"]["path"])
                    if task in moved:
                        if (read_json(result).get("exception_info") or {}).get("exception_type") == "CancelledError":
                            result.parent.rename(moved[task][1].with_name(f"cancelled-{uuid4().hex}"))
                        else:
                            del moved[task]
            for trial, archive in moved.values():
                archive.rename(trial)


async def execute_run(run_dir, *, retry_failed=False, limit=None):
    from harbor.job import Job
    from harbor.models.job.config import JobConfig

    manifest = read_json(run_dir / "manifest.json")
    if manifest.get("status") != "ready":
        raise ValueError("Experiment preparation did not finish; retain its evidence and start a new run.")
    if not matches_source(manifest):
        raise ValueError("Source changed since this experiment was created. Restore it or start a new experiment.")
    if manifest["harbor_version"] != importlib.metadata.version("harbor"):
        raise ValueError("Harbor version differs from the saved experiment.")
    if manifest["agent"] == "zuse" and model_settings() != manifest["model"]:
        raise ValueError("Model configuration differs from the saved experiment.")
    limits = manifest["execution_limits"]
    # Older experiments retain their original unbatched execution policy.
    pacer = TaskBatchPacer(limits["batch_size"], limits["batch_interval_seconds"]) if limits.get("batch_size") else None
    retries = failed_trials(run_dir, manifest["benchmarks"], limit) if retry_failed else []
    if retry_failed:
        print(f"Retrying {len(retries)} infrastructure failures in {run_dir.name}.", flush=True)
    tracker = await create_tracker(manifest)
    try:
        for benchmark in manifest["benchmarks"]:
            job_dir = run_dir / "harbor" / benchmark["name"]
            selected = [trial for trial in retries if trial.parent == job_dir]
            if retry_failed and not selected:
                continue
            if sha256(run_dir / f"{benchmark['name']}.config.json") != benchmark["config_sha256"]:
                raise ValueError("Saved Harbor configuration changed. Start a new experiment.")
            for task in benchmark["tasks"]:
                if digest_tree(run_dir / "tasks" / benchmark["name"] / task["name"]) != task["source_digest"]:
                    raise ValueError("A frozen benchmark task was modified.")
            config = JobConfig.model_validate(read_json(run_dir / f"{benchmark['name']}.config.json"))
            # Harbor may remove incomplete/cancelled attempts when resuming. Keep their original evidence first.
            for trial in job_dir.glob("*") if job_dir.exists() else []:
                if trial.is_dir():
                    result_file = trial / "result.json"
                    interrupted = not result_file.exists() or (read_json(result_file).get("exception_info") or {}).get("exception_type") == "CancelledError"
                    if interrupted:
                        backup = run_dir / "interrupted-attempts" / benchmark["name"] / f"{trial.name}-{uuid4().hex[:8]}"
                        shutil.copytree(trial, backup)
            count = len(selected) if retry_failed else len(benchmark["tasks"])
            print(f"Starting/resuming {benchmark['name']}: {count} tasks", flush=True)
            with archive_failures(run_dir, selected) as targets:
                job = await Job.create(config)
                if retry_failed:
                    # Harbor 0.28 reconciles the full locked plan on create. Restrict
                    # only the execution queue so unstarted tasks stay untouched.
                    pending = [t for t in job._remaining_trial_configs if t.task.path in targets]
                    if len(pending) != len(targets):
                        raise ValueError("Failed trials do not match the saved Harbor plan.")
                    job._remaining_trial_configs = pending
                if pacer:
                    job.on_trial_started(pacer.before_trial)
                if tracker and benchmark["name"] in DATASETS:
                    await tracker.attach(job, job_dir, benchmark)
                await job.run()
    finally:
        summary = generate(run_dir)
        print_summary(summary, run_dir)
        if tracker:
            await tracker.flush()


def main():
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8")
        sys.stderr.reconfigure(encoding="utf-8")
    load_dotenv(ROOT / ".env", override=False)
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="command", required=True)
    commands.add_parser("prepare-runtime")
    commands.add_parser("check")
    commands.add_parser("validate-curated", help="Qualify the curated task set with Harbor reference/no-op controls; no model calls.")
    run = commands.add_parser("run")
    run.add_argument("--suite", default="zuse-v1-smoke", choices=[p.stem for p in SUITES.glob("*.json")])
    run.add_argument("--label", default="")
    run.add_argument("--rpm", type=int, default=30)
    run.add_argument("--batch-size", type=positive_integer, default=10, help="Tasks per batch (default: 10).")
    run.add_argument("--batch-interval", type=interval_seconds, default=60,
                     help="Seconds to pause between batches (default: 60; 0 disables the pause).")
    run.add_argument("--baseline")
    run.add_argument("--limit", type=positive_integer, help="Maximum tasks per benchmark source.")
    run.add_argument("--agent", choices=["zuse", "oracle", "nop"], default="zuse")
    commands.add_parser("report").add_argument("run_id")
    resume = commands.add_parser("resume")
    resume.add_argument("run_id")
    resume.add_argument("--retry-failed", action="store_true", help="Only retry unscored infrastructure failures in this run.")
    resume.add_argument("--limit", type=positive_integer, help="Retry at most this many failures, oldest first.")
    args = parser.parse_args()
    if args.command == "resume" and args.limit and not args.retry_failed:
        resume.error("--limit requires --retry-failed")
    CACHE.mkdir(parents=True, exist_ok=True)
    try:
        if args.command == "prepare-runtime":
            print(prepare_runtime())
        elif args.command == "check":
            print("Harbor", importlib.metadata.version("harbor"))
            print("Node", subprocess.check_output(["node", "--version"]).decode().strip())
            require_docker()
            print("Docker Linux engine ready")
            print("Model", json.dumps(model_settings()))
            print("API key configured:", bool(os.environ.get("ZUSE_API_KEY", "").strip()))
            asyncio.run(check_connection())
        elif args.command == "report":
            path = validate_run_id(args.run_id)
            print_summary(generate(path), path)
        elif args.command == "validate-curated":
            from .curated import validate_curated
            require_docker()
            with FileLock(CACHE / "evaluation.lock", timeout=0):
                asyncio.run(validate_curated())
        else:
            # Concurrency 1 applies across evaluator invocations, not just within one Harbor job.
            with FileLock(CACHE / "evaluation.lock", timeout=0):
                require_docker()
                asyncio.run(new_run(args) if args.command == "run" else execute_run(
                    validate_run_id(args.run_id), retry_failed=args.retry_failed, limit=args.limit))
    except (Exception, KeyboardInterrupt) as error:
        print(f"Evaluation stopped: {error}", file=sys.stderr)
        raise SystemExit(1) from error
