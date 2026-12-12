"""Read-only task selection metadata; never added to the agent's instructions."""
import hashlib
import json
import re

from .runtime import ROOT
from .swebench_lite import LITE_REVISION

METADATA_FIELDS = ("title", "category", "split", "repo", "weakness_tags", "evaluation_focus", "harness_signals")


def fingerprint(value):
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def load_catalog(name, task_ids):
    if not re.fullmatch(r"[a-z0-9-]+", name):
        raise ValueError("Invalid diagnostic catalog name.")
    path = ROOT / "evals/catalog" / f"{name}.json"
    catalog = json.loads(path.read_text(encoding="utf-8"))
    if catalog["dataset"] != "SWE-bench/SWE-bench_Lite" or catalog["revision"] != LITE_REVISION or catalog["split"] != "test":
        raise ValueError("Diagnostic catalog differs from the pinned SWE-bench Lite dataset.")
    rows = catalog["tasks"]
    ids = [row["id"] for row in rows]
    if len(ids) != catalog["task_count"] or len(ids) != len(set(ids)) or sorted(ids) != sorted(task_ids or []):
        raise ValueError("Diagnostic catalog and suite task IDs must match exactly without duplicates.")
    return catalog, path


def verify_record(record, row):
    if record["base_commit"] != row["base_commit"] or record["repo"] != row["repo"]:
        raise ValueError(f"Diagnostic task identity changed: {row['id']}")
    for field, expected in row["fingerprints"].items():
        if fingerprint(record[field]) != expected:
            raise ValueError(f"Diagnostic task {field} changed since review: {row['id']}")
