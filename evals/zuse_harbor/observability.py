"""Live, metadata-only Langfuse export from the Harbor controller.

The provider SDK batches in the background. No telemetry network calls are
awaited while the agent is running. Local Harbor results remain authoritative.
"""
import asyncio
import hashlib
import os
from datetime import datetime
from pathlib import Path

from dotenv import dotenv_values

from .report import normalize, read_json
from .runtime import ROOT

DATASETS = {"humanevalfix": "HumanEvalFix", "quixbugs": "QuixBugs", "swe-bench-lite": "SWE-bench Lite"}
TOOLS = {"read", "write", "edit", "grep", "find", "ls", "exec_command", "write_stdin", "readOutput", "updateTask"}
_active = {}


def active_trial(logs):
    return _active.get(Path(logs).resolve().parent)


def identifier(seed):
    return hashlib.sha256(seed.encode()).hexdigest()[:32]


def warn(stage, exc):
    # SDK exceptions can contain headers or request bodies.
    print(f"Langfuse {stage} failed ({type(exc).__name__}). Keeping local eval results.", flush=True)


def settings():
    local = dotenv_values(ROOT / ".env.langfuse", interpolate=False)
    # Don't combine credentials from one installation with another host.
    keys = ("LANGFUSE_BASE_URL", "LANGFUSE_PUBLIC_KEY", "LANGFUSE_SECRET_KEY")
    source = os.environ if any(k in os.environ for k in keys) else local
    return {**{k: source.get(k) for k in keys},
            **{k: os.environ.get(k, local.get(k)) for k in ("ZUSE_LANGFUSE_BASELINE", "ZUSE_LANGFUSE_ENABLED")}}


def connect(config):
    from langfuse import Langfuse
    from opentelemetry.sdk.trace import TracerProvider
    return Langfuse(public_key=config["LANGFUSE_PUBLIC_KEY"], secret_key=config["LANGFUSE_SECRET_KEY"],
                    base_url=config["LANGFUSE_BASE_URL"], environment="zuse-live",
                    additional_headers={"x-langfuse-ingestion-version": "4"},
                    timeout=3, flush_interval=2, tracer_provider=TracerProvider())


def load_baseline(config):
    name = config.get("ZUSE_LANGFUSE_BASELINE")
    if not name or Path(name).name != name or name in (".", ".."):
        return {}
    folder = ROOT / "evals/runs" / name
    path = folder / "combined-results.json"
    if not path.exists():
        path = folder / "summary.json"
    baseline = {}
    for row in read_json(path)["tasks"]:
        trial = Path(row["artifacts"]["trial"].replace("\\", "/")).name
        source = row.get("source_run_id", name)
        folder = ROOT / "evals/runs" / source / "harbor" / row["benchmark"] / trial
        row["verifier_error"] = not row["success"] and invalid_verifier(folder)
        baseline[row["task_id"]] = row
    return baseline


def invalid_verifier(folder):
    log = folder / "verifier/test-stdout.txt"
    if not log.exists():
        return False
    with log.open(encoding="utf-8", errors="replace") as stream:
        return any("requires pytest-2.0, actual pytest-0.1.dev" in line for line in stream)


def scores(row, usable, prior=None):
    if row["agent_timeout"]:
        status = "Timeout"
    elif not usable:
        status = "Verifier error" if row["reward_valid"] or row["failure_class"] == "benchmark" else "Unscored"
    else:
        status = "Passed" if row["success"] else "Failed checks"
    wait = row["rate_limit_wait_ms"]
    tokens = None if None in (row["input_tokens"], row["output_tokens"]) else row["input_tokens"] + row["output_tokens"]
    values = dict(outcome=status, attemptOutcome=status, solved=int(row["success"] and usable),
                  coverage=int(usable), timeout=int(row["agent_timeout"]), agentSeconds=row["execution_time_seconds"],
                  tokens=tokens, requests=row["llm_calls"], tools=row["tool_calls"], toolErrors=row["failed_tool_calls"],
                  attempt429s=row["rate_limit_responses"], attemptRetries=row["http_retries"],
                  attemptWaitSeconds=None if wait is None else wait / 1000)
    if usable:
        values["resolved"] = int(row["success"])
        if row["checks"] and row["checks"]["failed"]:
            values["failedChecks"] = row["checks"]["failed"]
    # Only compare like-for-like task revisions. The baseline includes two
    # corrected trials and a known false zero from the broken pytest installer.
    if prior:
        change = "Unscored"
        if not row["task_checksum"] or row["task_checksum"] != prior["task_checksum"]:
            change = "Changed task"
        elif usable and prior["reward_valid"] and not prior.get("verifier_error"):
            delta = int(row["success"]) - int(prior["success"])
            change = {1: "Newly solved", -1: "Regressed", 0: "Retained" if row["success"] else "Still failing"}[delta]
            values.update(pairedBaselineSolved=int(prior["success"]), pairedCurrentSolved=int(row["success"]))
            for key, score in (("execution_time_seconds", "agentSeconds"), ("llm_calls", "requests")):
                if values[score] is not None and prior[key] is not None:
                    values[score+"Delta"] = values[score] - prior[key]
            if None not in (tokens, prior["input_tokens"], prior["output_tokens"]):
                values["tokensDelta"] = tokens - prior["input_tokens"] - prior["output_tokens"]
        values["change"] = change
    return {name: value for name, value in values.items() if value is not None}


class TrialTrace:
    def __init__(self, tracker, event, dataset_id, item_id):
        self.tracker = tracker
        self.key = event.task_name
        self.pending = {}
        m = tracker.manifest
        run, bench = m["run_id"], tracker.dataset
        trial = str(event.trial_id)
        self.model = m["model"]["model"]
        self.root = tracker.client.start_observation(
            trace_context={"trace_id": identifier(f"zuse/{run}/{trial}")},
            name=self.key.split("/")[-1].split("__")[-1], as_type="agent", input={"task": self.key},
            metadata={"run": run, "trial": trial, "benchmark": bench, "prompt": m["prompt_version"],
                      "source": m["source_hash"], "model": self.model, "baseline": tracker.baseline_id})
        self.attrs = {"session.id": run, "langfuse.trace.name": bench, "langfuse.release": m["zuse_commit"],
                      "langfuse.version": m["prompt_version"], "langfuse.trace.tags": [bench, m["prompt_version"]],
                      "langfuse.experiment.id": identifier(run + "/" + bench),
                      "langfuse.experiment.name": f"{m['prompt_version']} · {bench} · {run}",
                      "langfuse.experiment.dataset.id": dataset_id, "langfuse.experiment.item.id": item_id,
                      "langfuse.experiment.item.root_observation_id": self.root.id}
        self.link(self.root)
        self.root.create_event(name="Trial started")

    def link(self, span):
        # Harbor owns the experiment loop. Attach the v4 experiment attributes
        # used by the original OTLP importer without calling run_experiment.
        span._otel_span.set_attributes(self.attrs)
        return span

    def begin(self, key, name, kind, **kwargs):
        if key in self.pending:
            self.end(key, level="ERROR")
        self.pending[key] = self.link(self.root.start_observation(name=name, as_type=kind, **kwargs))

    def end(self, key, **kwargs):
        span = self.pending.pop(key, None)
        if span:
            span.update(**kwargs)
            span.end()

    def bridge(self, msg):
        try:
            kind = msg.get("type")
            if kind == "generation.started":
                self.begin("model", "Model response", "generation", model=self.model)
            elif kind == "generation.ended":
                u = msg.get("usage")
                usage = None if not u else dict(input=u["input"], output=u["output"],
                    cache_read_input_tokens=u["cacheRead"], cache_creation_input_tokens=u["cacheWrite"],
                    total=sum(u[k] for k in ("input", "output", "cacheRead", "cacheWrite")))
                self.end("model", usage_details=usage, level="ERROR" if msg["error"] else "DEFAULT")
            elif kind == "provider_status":
                self.root.create_event(name="HTTP 429", level="WARNING")
            elif kind == "event":
                event = msg["event"]
                if event["type"] == "tool.started":
                    name = event["name"]
                    self.begin(("tool", event["id"]), name if name in TOOLS else "tool", "tool")
                elif event["type"] == "tool.completed":
                    self.end(("tool", event["id"]), level="ERROR" if event["isError"] else "DEFAULT")
        except Exception as exc:
            warn("event", exc)

    def finish(self, folder):
        path = folder / "result.json"
        result = read_json(path)
        cancelled = (result.get("exception_info") or {}).get("exception_type") == "CancelledError"
        row = normalize(result, path, self.tracker.benchmark["name"],
                        self.tracker.benchmark.get("reward_key", "reward"), self.tracker.benchmark.get("pass_reward", 1))
        usable = bool(row["reward_valid"] and row["reward"] is not None and not invalid_verifier(folder))
        values = scores(row, usable, self.tracker.baseline.get(self.key))
        output = {"outcome": "Cancelled" if cancelled else values["outcome"], "rawReward": row["reward"],
                  "checks": row["checks"] if usable else None, "change": values.get("change")}
        self.end("grader", output=output, level="DEFAULT" if usable else "ERROR")
        for key in list(self.pending):
            self.end(key, level="ERROR")
        self.root.update(output=output, level="DEFAULT" if usable and row["success"] else "WARNING" if usable else "ERROR")
        self.root.end()
        if not cancelled:
            for name, value in values.items():
                self.tracker.client.create_score(trace_id=self.root.trace_id, observation_id=self.root.id,
                    score_id=identifier(self.root.trace_id+"/"+name), name=name, value=value,
                    timestamp=datetime.fromisoformat(result["finished_at"]),
                    data_type="CATEGORICAL" if isinstance(value, str) else "NUMERIC")
            print(f"Langfuse queued {self.key}: {values['outcome']} ({values.get('change', 'no baseline')})",
                  flush=True)


class Tracker:
    def __init__(self, client, manifest, baseline, baseline_id):
        self.client, self.manifest = client, manifest
        self.baseline, self.baseline_id = baseline, baseline_id

    async def attach(self, job, job_dir, benchmark):
        self.benchmark = benchmark
        self.dataset = DATASETS[benchmark["name"]]
        try:
            dataset = await asyncio.to_thread(self.client.get_dataset, self.dataset)
            items = {item.id for item in dataset.items}
        except Exception as exc:
            warn("dataset lookup", exc)
            return

        async def start(event):
            try:
                item = identifier("dataset/" + event.task_name)
                if item not in items:
                    print(f"Langfuse: no matching baseline item for {event.task_name}.", flush=True)
                    return
                folder = (job_dir / event.trial_name).resolve()
                _active[folder] = TrialTrace(self, event, dataset.id, item)
            except Exception as exc:
                warn("start", exc)

        async def verify(event):
            trace = _active.get((job_dir / event.trial_name).resolve())
            if trace:
                try:
                    trace.begin("grader", "Harbor verification", "evaluator")
                except Exception as exc:
                    warn("verification", exc)

        async def finish(event):
            trace = _active.pop((job_dir / event.trial_name).resolve(), None)
            if trace:
                try:
                    trace.finish(job_dir / event.trial_name)
                except Exception as exc:
                    warn("finalization", exc)

        job.on_trial_started(start)
        job.on_verification_started(verify)
        job.on_trial_ended(finish)

    async def flush(self):
        try:
            await asyncio.to_thread(self.client.flush)
        except Exception as exc:
            warn("flush", exc)


async def create_tracker(manifest):
    if manifest["agent"] != "zuse" or not manifest.get("comparison_eligible", True):
        return None
    try:
        config = settings()
        if config["ZUSE_LANGFUSE_ENABLED"] == "0" or not any(config[k] for k in
                ("LANGFUSE_BASE_URL", "LANGFUSE_PUBLIC_KEY", "LANGFUSE_SECRET_KEY")):
            return None
        if not all(config[k] for k in ("LANGFUSE_BASE_URL", "LANGFUSE_PUBLIC_KEY", "LANGFUSE_SECRET_KEY")):
            print("Langfuse disabled: configure the host and both project keys together.", flush=True)
            return None
        client = await asyncio.to_thread(connect, config)
        try:
            baseline = load_baseline(config)
        except Exception as exc:
            warn("baseline lookup", exc)
            baseline = {}
        print(f"Langfuse live eval logging enabled. Baseline contains {len(baseline)} tasks.", flush=True)
        return Tracker(client, manifest, baseline, config["ZUSE_LANGFUSE_BASELINE"])
    except Exception as exc:
        warn("configuration", exc)
        return None


async def check_connection():
    """Read-only preflight. Never submit scores or issue model requests."""
    tracker = await create_tracker({"agent": "zuse"})
    if not tracker:
        print("Langfuse is inactive.")
        return
    try:
        for benchmark, dataset_name in DATASETS.items():
            dataset = await asyncio.to_thread(tracker.client.get_dataset, dataset_name)
            actual = {item.id for item in dataset.items}
            expected = {identifier("dataset/" + key) for key, row in tracker.baseline.items()
                        if row["benchmark"] == benchmark}
            print(f"Langfuse {dataset_name}: {len(expected & actual)}/{len(expected)} baseline IDs matched")
            if not expected or not expected.issubset(actual):
                raise ValueError("Missing baseline dataset items.")
    except Exception as exc:
        raise ValueError("Check Langfuse service, project keys and baseline datasets.") from exc
