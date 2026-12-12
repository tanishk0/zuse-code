"""Replay archived submissions through Harbor's corrected grader, without model calls."""
import argparse
import asyncio
import hashlib
import json
import shutil
import sys
from pathlib import Path

from filelock import FileLock
from harbor.job import Job
from harbor.models.job.config import JobConfig
from harbor.models.trial.config import TaskConfig

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from zuse_harbor.curated import WORK, QUIXBUGS_GRADER_VERSION, fetch_tasks, load_catalog, normalize_package
from zuse_harbor.runner import digest_tree, require_docker, validate_run_id
from zuse_harbor.runtime import CACHE


async def replay(run_id):
    run = validate_run_id(run_id)
    recipe = load_catalog()["recipe"]
    names = ["quixbugs/python-shunting_yard", "quixbugs/python-breadth_first_search"]
    templates = {name: normalize_package(path, "quixbugs", name, content, recipe)
        for name, path, content in await fetch_tasks("quixbugs", names)}
    cases = [("saved-shunting", "shunting_yard", 1), ("saved-bfs", "breadth_first_search", 0),
             ("unchanged-shunting", "shunting_yard", 0)]
    root = WORK / "regressions" / f"{run_id}-grader-{QUIXBUGS_GRADER_VERSION}"
    tasks, expected = [], {}
    for label, task, reward in cases:
        target = root / "tasks" / label
        template = templates["quixbugs/python-" + task]
        shutil.copytree(template, target, dirs_exist_ok=True)
        candidate = target / "solution/submission"
        candidate.mkdir(exist_ok=True)
        if label.startswith("saved-"):
            trial = next((run / "harbor/quixbugs").glob("python-" + task + "__*"))
            for filename in (task + ".py", "fixed_" + task + ".py"):
                shutil.copyfile(trial / "agent/workspace" / filename, candidate / filename)
        else:
            # An unchanged buggy output must still fail, even when a fixed output can pass.
            shutil.copyfile(template / "environment" / (task + ".py"), candidate / ("fixed_" + task + ".py"))
        (target / "solution/solve.sh").write_text("#!/bin/bash\nset -eu\ntest ! -e /tests\ncp /solution/submission/*.py /app/\n", encoding="utf-8", newline="\n")
        tasks.append(TaskConfig(path=target, source="grader-regression").model_dump(mode="json"))
        expected[label] = reward
    fingerprint = hashlib.sha256("".join(digest_tree(Path(task["path"])) for task in tasks).encode()).hexdigest()[:12]
    name = "quixbugs-grader-" + fingerprint
    config = JobConfig.model_validate({"job_name": name, "jobs_dir": str(root / "jobs"), "tasks": tasks,
        "agents": [{"name": "oracle"}], "n_concurrent_trials": 1, "n_samples": 1, "quiet": True,
        "retry": {"max_retries": 0}, "environment": {"type": "docker", "delete": True}})
    job = await Job.create(config)
    await job.run()
    observed = {}
    for path in (root / "jobs" / name).glob("*/result.json"):
        result = json.loads(path.read_text(encoding="utf-8"))
        label = Path(result["config"]["task"]["path"]).name
        assert not result.get("exception_info"), result.get("exception_info")
        assert result["reward_valid"], result
        observed[label] = result["verifier_result"]["rewards"]["reward"]
    assert observed == expected, (observed, expected)
    print("Grader regression passed: saved shunting fix passes; saved BFS and unchanged buggy output still fail.")
    print("Evidence:", root / "jobs" / name)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("run_id")
    args = parser.parse_args()
    require_docker()
    with FileLock(CACHE / "evaluation.lock", timeout=0):
        asyncio.run(replay(args.run_id))
