"""Pinned public repair tasks, qualified by Harbor reference/no-op controls; no model calls."""
import asyncio
import ast
import hashlib
import json
import re
import shutil
import subprocess
from datetime import datetime, timezone
from pathlib import Path

from .runtime import ROOT, CACHE, sha256
from .runner import digest_tree

CATALOG = ROOT / "evals/catalog/zuse-v1.json"
WORK = CACHE / "zuse-v1"
RECIPE_VERSION = 1
QUIXBUGS_GRADER_VERSION = 2
SEED = "zuse-eval-v1-2026-12"
DEPENDENCIES = "pytest==8.4.1 numpy==2.2.6 pytest-timeout==2.4.0"
SOURCES = {
    "humanevalfix": {"dataset": "bigcode/humanevalfix", "ref": "sha256:f3188245370b2ea142c6442591299c955202cfdf822371b4c6e9e5baf7dafe32",
        "image": "python:3.12-bookworm", "url": "https://huggingface.co/datasets/bigcode/humanevalpack", "license": "MIT"},
    "quixbugs": {"dataset": "quixbugs/quixbugs", "ref": "sha256:ca0bfa8d0092da50f9421e94e2c77c34be92bd2b2e50e562c6547d92edb896d1",
        "image": "python:3.11-slim", "url": "https://github.com/jkoppel/QuixBugs", "license": "MIT"},
}
VERIFIER = """#!/bin/bash
set -uo pipefail
cd /tests
mkdir -p /logs/verifier
if timeout 30s python -m pytest /tests/test_outputs.py -v -rA --tb=short --timeout=5 --junitxml=/logs/verifier/junit.xml; then
  echo 1 > /logs/verifier/reward.txt
else
  echo 0 > /logs/verifier/reward.txt
fi
"""


def write_json(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(value, indent=2) + "\n", encoding="utf-8")


def load_catalog():
    if not CATALOG.exists():
        raise ValueError("Zuse Eval v1 has not been validated. Run npm run eval -- validate-curated first.")
    catalog = json.loads(CATALOG.read_text(encoding="utf-8"))
    if catalog["recipe"]["version"] != RECIPE_VERSION:
        raise ValueError("Curated task preparation changed; revalidate before running agents.")
    return catalog


def write_catalog_report(catalog):
    rows = catalog["tasks"]
    report = ["# Zuse Eval v1: validated tasks", "",
        f"Validated (UTC): {catalog['validated_at']}. **{len(rows)} tasks**; reference fixes pass and untouched code fails.", "",
        "Each accepted task has two real Harbor/Docker control trials: reference reward 1 and no-op reward 0, both valid and without trial errors.",
        "These controls validate the tasks and grader setup. They do not measure Zuse/model performance or prove repeated-run stability.", "",
        "The default smoke run uses the first three development tasks from each source. Full runs use every row below.",
        "Setup/bootstrap is normalized. QuixBugs' one-line check uses a controller-held original; buggy code, reference fixes, assertions and diff helpers are unchanged.", "",
        "[Machine-readable catalog and control result paths](zuse-v1.json) · [Selection and preparation rules](README.md)", "",
        "| Task ID | Function | Category | Split | Reference | Untouched |",
        "|---|---|---|---|---:|---:|"]
    for row in rows:
        report.append(f"| {row['id']} | {row['title']} | {row['category']} | {row['split']} | 1 | 0 |")
    report += ["", f"Excluded candidates: **{len(catalog['excluded'])}**. Details, including failed controls, are in the JSON catalog.", "",
        "Raw control trials are kept in `evals/.cache/zuse-v1/validation/`. Normal Zuse runs are saved separately under `evals/runs/`.",
        "Scope: Python function repair on public benchmarks; this is a local regression suite, not an official leaderboard score.", ""]
    CATALOG.with_suffix(".md").write_text("\n".join(report), encoding="utf-8")


def normalize_package(upstream, source, upstream_name, content_hash, recipe):
    """Only environment/bootstrap changes; test assertions, buggy code and solutions stay unchanged."""
    name = upstream_name.rsplit("/", 1)[-1]
    if not re.fullmatch(r"[a-zA-Z0-9_-]+", name):
        raise ValueError("Unsafe upstream task name")
    source_recipe = dict(recipe)
    if source == "quixbugs":
        source_recipe["quixbugs_grader_version"] = QUIXBUGS_GRADER_VERSION
    recipe_id = hashlib.sha256(json.dumps(source_recipe, sort_keys=True).encode()).hexdigest()[:16]
    target = WORK / recipe_id / "tasks" / source / name
    marker = target / "zuse-provenance.json"
    if marker.exists():
        return target
    if target.exists():
        if target.is_symlink() or not target.resolve().is_relative_to(WORK.resolve()):
            raise ValueError("Unsafe partial task path")
        shutil.rmtree(target)
    if any(p.is_symlink() for p in upstream.rglob("*")):
        raise ValueError("Task package contains symbolic links")
    shutil.copytree(upstream, target)
    env = target / "environment"
    if (env / "tests").exists() or (env / "solution").exists():
        raise ValueError("Hidden assets found in image build context")
    workspace = "/workspace" if source == "humanevalfix" else "/app"
    copy = "COPY workspace/ /workspace/" if source == "humanevalfix" else "COPY *.py /app/"
    dockerfile = (f"FROM {recipe['images'][source]}\n"
        f"RUN python -m pip install --no-cache-dir {DEPENDENCIES}\n"
        "RUN command -v bash && command -v tar && command -v timeout\n"
        f"WORKDIR {workspace}\n{copy}\n")
    (env / "Dockerfile").write_text(dockerfile, encoding="utf-8", newline="\n")
    (target / "tests/test.sh").write_text(VERIFIER, encoding="utf-8", newline="\n")
    grader_changes = {}
    if source == "quixbugs":
        # Upload the original with hidden tests, after rollout. The agent's working
        # copy must never determine the baseline used by the one-line-change check.
        original_name = name.removeprefix("python-") + ".py"
        original = env / original_name
        baseline = target / "tests/originals" / original_name
        baseline.parent.mkdir()
        shutil.copyfile(original, baseline)
        test_file = target / "tests/test_outputs.py"
        test_source = test_file.read_text(encoding="utf-8")
        old = f'original_path = "/app/{original_name}"'
        new = f'original_path = "/tests/originals/{original_name}"'
        if test_source.count(old) != 1:
            raise ValueError(f"Unexpected QuixBugs baseline assignment: {upstream_name}")
        test_file.write_text(test_source.replace(old, new), encoding="utf-8", newline="\n")
        grader_changes = {"version": QUIXBUGS_GRADER_VERSION, "baseline": baseline.relative_to(target).as_posix(),
            "baseline_sha256": sha256(baseline), "test_outputs_sha256": sha256(test_file),
            "change": "One-line check compares against controller-held original; assertions and diff helper unchanged."}
    config = (target / "task.toml").read_text(encoding="utf-8")
    config = re.sub(r'^docker_image\s*=.*\n', '', config, flags=re.MULTILINE)
    config = config.replace("[agent]\n", '[agent]\nnetwork_mode = "no-network"\n')
    config = config.replace("[verifier]\n", '[verifier]\nnetwork_mode = "no-network"\n')
    config = re.sub(r'(\[verifier\][\s\S]*?timeout_sec\s*=\s*)[\d.]+', r'\g<1>60.0', config, count=1)
    config = re.sub(r'allow_internet\s*=\s*true', 'allow_internet = false', config)
    (target / "task.toml").write_text(config, encoding="utf-8", newline="\n")
    # Only the approved baseline-path assignment changes; assertions/helpers and reference fixes stay intact.
    assertions = {p.relative_to(upstream).as_posix(): sha256(p) for folder in ("tests", "solution")
                  for p in (upstream / folder).rglob("*") if p.is_file() and p.name != "test.sh"}
    for relative, expected in assertions.items():
        if source == "quixbugs" and relative == "tests/test_outputs.py":
            continue
        if sha256(target / relative) != expected:
            raise ValueError(f"Changed benchmark assertion/reference: {relative}")
    provenance = {"source": source, "upstream_name": upstream_name, "upstream_content_hash": content_hash,
        "dataset": SOURCES[source]["dataset"], "dataset_ref": SOURCES[source]["ref"],
        "upstream_digest": digest_tree(upstream), "assertion_and_reference_hashes": assertions, "recipe": recipe}
    if grader_changes:
        provenance["grader_changes"] = grader_changes
    write_json(marker, provenance)
    return target


async def fetch_tasks(source, names):
    from harbor.models.job.config import DatasetConfig
    from harbor.tasks.client import TaskClient
    spec = SOURCES[source]
    configs = await DatasetConfig(name=spec["dataset"], ref=spec["ref"], task_names=names).get_task_configs()
    if names and {c.get_task_id().get_name() for c in configs} != set(names):
        raise ValueError("Pinned dataset does not contain every requested task")
    fetched = await TaskClient().download_tasks([c.get_task_id() for c in configs])
    return [(c.get_task_id().get_name(), p.path, p.content_hash) for c, p in zip(configs, fetched.results, strict=True)]


async def prepare_curated(source, smoke=False, limit=None):
    catalog = load_catalog()
    if source == "quixbugs" and catalog.get("grader_versions", {}).get(source) != QUIXBUGS_GRADER_VERSION:
        raise ValueError("QuixBugs grading changed. Run npm run eval -- validate-curated before starting a new evaluation.")
    rows = [r for r in catalog["tasks"] if r["source"] == source and (not smoke or r["split"] == "development")]
    if smoke:
        rows = rows[:3]
    if limit:
        rows = rows[:limit]
    fetched = {name: (path, content) for name, path, content in await fetch_tasks(source, [r["upstream_name"] for r in rows])}
    paths = []
    for row in rows:
        upstream, content = fetched[row["upstream_name"]]
        target = normalize_package(upstream, source, row["upstream_name"], content, catalog["recipe"])
        if digest_tree(target) != row["task_digest"]:
            raise ValueError(f"Curated task changed since validation: {row['id']}")
        paths.append(target)
    return paths[0].parent, [p.name for p in paths]


def describe(path, source):
    files = sorted((path / "environment").rglob("*.py"))
    functions = []
    for file in files:
        try:
            functions += [n.name for n in ast.parse(file.read_text(encoding="utf-8")).body
                          if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef)) and n.name != "check"]
        except (SyntaxError, UnicodeError):
            continue
    title = functions[0] if functions else path.name
    keywords = {
        "graphs": ("graph", "path", "tree", "cycle", "topological", "breadth", "depth"),
        "sorting-search": ("sort", "search", "sorted", "kth", "index"),
        "numeric": ("factor", "prime", "sum", "gcd", "sqrt", "number", "integer", "digit", "base", "fibo"),
        "strings": ("string", "palindrome", "paren", "word", "text", "substring", "prefix", "suffix"),
    }
    category = next((key for key, words in keywords.items() if any(w in title for w in words)), "sequence-logic")
    return title, category


async def controls(path, source):
    from harbor.job import Job
    from harbor.models.job.config import JobConfig
    from harbor.models.trial.config import TaskConfig
    digest = digest_tree(path)
    name = f"{source}-{path.name}-{digest[:10]}"
    config = JobConfig.model_validate({"job_name": name, "jobs_dir": str(WORK / "validation"),
        "tasks": [TaskConfig(path=path, source=source).model_dump(mode="json")],
        "agents": [{"name": "oracle"}, {"name": "nop"}], "n_concurrent_trials": 1,
        "n_samples": 1, "quiet": True, "retry": {"max_retries": 0}, "environment": {"type": "docker", "delete": True}})
    job = await Job.create(config)
    await job.run()
    outcomes = {}
    for result_file in (WORK / "validation" / name).glob("*/result.json"):
        result = json.loads(result_file.read_text(encoding="utf-8"))
        agent = result.get("agent_info", {}).get("name") or result.get("config", {}).get("agent", {}).get("name")
        outcomes[agent] = {"reward": (result.get("verifier_result") or {}).get("rewards", {}).get("reward"),
            "valid": result.get("reward_valid", False), "exception": (result.get("exception_info") or {}).get("exception_type"),
            "result": result_file.relative_to(ROOT).as_posix()}
    passed = all(outcomes.get(agent, {}).get("valid") and outcomes[agent]["reward"] == reward
                 and outcomes[agent]["exception"] is None for agent, reward in (("oracle", 1), ("nop", 0)))
    return passed, outcomes


async def validate_curated():
    """Build a frozen 60-task set using deterministic candidate order and executable controls."""
    WORK.mkdir(parents=True, exist_ok=True)
    recipe_file = WORK / "recipe.json"
    locked_catalog = load_catalog() if CATALOG.exists() else None
    if locked_catalog:
        recipe = locked_catalog["recipe"]
    elif recipe_file.exists():
        recipe = json.loads(recipe_file.read_text(encoding="utf-8"))
    else:
        images = {}
        for source, spec in SOURCES.items():
            subprocess.run(["docker", "pull", spec["image"]], check=True)
            images[source] = subprocess.check_output(["docker", "image", "inspect", spec["image"],
                "--format", "{{index .RepoDigests 0}}"], text=True).strip()
        recipe = {"version": RECIPE_VERSION, "images": images, "dependencies": DEPENDENCIES,
            "verifier_timeout_seconds": 60, "pytest_timeout_seconds": 5, "network": "disabled during agent and verifier",
            "modifications": ["digest-pinned base images", "preinstalled pinned test dependencies", "offline verifier bootstrap with unchanged assertions",
                              "bounded verifier execution and JUnit logs", "agent and verifier network disabled"]}
        write_json(recipe_file, recipe)
    if recipe["version"] != RECIPE_VERSION or recipe["dependencies"] != DEPENDENCIES:
        raise ValueError("Cached preparation recipe differs from this harness; use a new versioned collection.")
    accepted, excluded = [], []
    for source in SOURCES:
        names = [row["upstream_name"] for row in locked_catalog["tasks"] if row["source"] == source] if locked_catalog else None
        configs = await fetch_tasks(source, names)
        configs = [c for c in configs if source != "quixbugs" or "/python-" in c[0]]
        configs.sort(key=lambda c: hashlib.sha256((SEED + c[0]).encode()).hexdigest())
        count = 0
        for name, upstream, content_hash in configs:
            print(f"Validating {source}: {name} ({count}/30 accepted)", flush=True)
            path = normalize_package(upstream, source, name, content_hash, recipe)
            valid, outcomes = await controls(path, source)
            row = {"id": f"{source}/{path.name}", "source": source, "name": path.name, "upstream_name": name,
                "upstream_content_hash": content_hash, "task_digest": digest_tree(path), "validation": outcomes}
            if valid:
                title, category = describe(path, source)
                row.update(title=title, category=category, split="held-out" if count >= 25 else "development",
                    selection_reason="Deterministic seeded order; reference passes and untouched/no-op fails; selected before any Zuse model run.")
                accepted.append(row)
                count += 1
                print(f"Accepted {row['id']}: reference=1, no-op=0", flush=True)
            else:
                row["exclusion_reason"] = "Reference/no-op controls did not meet the required rewards without errors."
                excluded.append(row)
                print(f"Excluded {row['id']}: {outcomes}", flush=True)
            write_json(WORK / "progress.json", {"accepted": accepted, "excluded": excluded, "recipe": recipe})
            if not valid and locked_catalog:
                raise ValueError(f"Frozen task failed qualification: {row['id']}. Catalog unchanged; inspect the control results.")
            if count == 30:
                break
        if count < 30:
            raise ValueError(f"Only {count} validated tasks available from {source}; collection is incomplete.")
    catalog = {"schema_version": 1, "name": "Zuse Eval v1", "validated_at": datetime.now(timezone.utc).isoformat(),
        "grader_versions": {"quixbugs": QUIXBUGS_GRADER_VERSION},
        "seed": SEED, "selection": "First 30 qualifying tasks per source in SHA-256(seed + upstream task ID) order; no model outcomes used.",
        "task_count": len(accepted), "development_tasks": 50, "held_out_tasks": 10,
        "scope": "Python function repair, not a full repository engineering benchmark", "sources": SOURCES,
        "recipe": recipe, "tasks": accepted, "excluded": excluded}
    write_json(CATALOG, catalog)
    write_catalog_report(catalog)
    print(f"Validated and locked {len(accepted)} tasks: {CATALOG}", flush=True)


if __name__ == "__main__":
    asyncio.run(validate_curated())
