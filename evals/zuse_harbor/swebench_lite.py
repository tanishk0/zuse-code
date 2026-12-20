"""Use Harbor's official SWE adapter with the pinned official Lite split, not Verified."""
import importlib
import importlib.metadata
import json
import os
import sys
import types
import urllib.request
from pathlib import Path

from .runtime import ROOT, CACHE, sha256

HARBOR_ADAPTER_COMMIT = "5e117052dfa4a6262c93fc5d5655473b0ce38969"
LITE_REVISION = "b0dde1093fe417d83b7184254edf8199c1f0dff5"
# Same versions as the two corrected baseline trials. The shallow repository
# lacks tags, so reinstalling without these pins produces pytest 0.1.dev1.
PYTEST_VERSIONS = {
    "pytest-dev__pytest-7220": "5.4.1.dev380+g56bf819c2.d20260815",
    "pytest-dev__pytest-8365": "6.3.0.dev202+g4964b468c.d20260815",
}


def pin_pytest_verifier(target):
    version = PYTEST_VERSIONS.get(target.name)
    if version:
        script = target / "tests/test.sh"
        source = script.read_bytes()
        install = b"python -m pip install -e ."
        if source.count(install) != 1 or b"SETUPTOOLS_SCM_PRETEND_VERSION=" in source:
            raise ValueError(f"Unexpected pytest verifier installer in {target.name}")
        script.write_bytes(source.replace(install, f"SETUPTOOLS_SCM_PRETEND_VERSION={version} ".encode() + install))
    return version


FILES = ["__init__.py", "adapter.py", "utils.py", "task-template/instruction.md", "task-template/task.toml",
         "task-template/tests/test.sh", "task-template/environment/Dockerfile", "task-template/solution/solve.sh"]


def prepare_lite(task_ids=None, limit=None, catalog=None):
    from datasets import load_dataset

    if os.name == "nt":
        # SWE-bench's package __init__ eagerly imports its Linux process runner (resource).
        # Metadata generation needs only the unchanged constants/test-spec modules. Expose their
        # real installed package paths without importing the unrelated execution entry points.
        installed = Path(importlib.metadata.distribution("swebench").locate_file("swebench"))
        for name, path in (("swebench", installed), ("swebench.harness", installed / "harness")):
            if name not in sys.modules:
                package = types.ModuleType(name)
                package.__path__ = [str(path)]
                sys.modules[name] = package

    upstream = CACHE / "upstream" / HARBOR_ADAPTER_COMMIT
    package = upstream / "swebench_adapter"
    base = f"https://raw.githubusercontent.com/harbor-framework/harbor/{HARBOR_ADAPTER_COMMIT}/adapters/swebench/src/swebench_adapter/"
    for relative in FILES:
        path = package / relative
        if not path.exists():
            path.parent.mkdir(parents=True, exist_ok=True)
            urllib.request.urlretrieve(base + relative, path)
    sys.path.insert(0, str(upstream))
    adapter = importlib.import_module("swebench_adapter.adapter")
    dataset = load_dataset("SWE-bench/SWE-bench_Lite", revision=LITE_REVISION, split="test")
    if len(dataset) != 300:
        raise ValueError("The pinned official Lite test split must contain 300 instances.")
    records = {record["instance_id"]: record for record in dataset}
    if catalog:
        from .diagnostics import verify_record
        for row in catalog["tasks"]:
            if row["id"] not in records:
                raise ValueError(f"Reviewed task missing from pinned dataset: {row['id']}")
            verify_record(records[row["id"]], row)
    ids = sorted(task_ids or records)
    if limit:
        ids = ids[:limit]
    for instance in ids:
        if instance not in records:
            raise ValueError(f"Unknown Lite instance: {instance}")

    class LiteLoader(adapter.SWEBenchLoader):
        def __init__(self):
            # Image resolution can fetch repository dependency metadata. Resolve
            # only the requested tasks, rather than all 300 for a small suite.
            self._by_id = {instance: records[instance] for instance in ids}

    adapter.SWEBenchLoader = LiteLoader
    output = CACHE / "swebench-lite" / LITE_REVISION
    converter = adapter.SWEBenchAdapter(output_dir=output)
    isolation_script = ROOT / "evals/templates/isolate-swe-git.sh"
    provenance = {"recipe_version": 3, "isolation_script_sha256": sha256(isolation_script),
        "dataset": "SWE-bench/SWE-bench_Lite", "split": "test", "revision": LITE_REVISION,
        "adapter_commit": HARBOR_ADAPTER_COMMIT, "upstream_files": {relative: sha256(package / relative) for relative in FILES},
        "modifications": ["Lite loader and task identity", "agent network disabled; verifier network retained",
                          "parser Python and compatibility dependencies pinned", "Git object graph limited to exact base commit/tree"]}
    for instance in ids:
        path = output / instance
        if path.exists() and (path / "provenance.json").exists():
            if json.loads((path / "provenance.json").read_text(encoding="utf-8")) == provenance:
                continue
        path = converter.generate_task(instance, instance, overwrite=path.exists())
        config = (path / "task.toml").read_text(encoding="utf-8")
        config = config.replace("swebench-verified__", "swebench-lite__").replace("SWE-bench Verified", "SWE-bench Lite")
        config = config.replace('[agent]\nnetwork_mode = "public"', '[agent]\nnetwork_mode = "no-network"')
        (path / "task.toml").write_text(config, encoding="utf-8")
        script = (path / "tests/test.sh").read_text(encoding="utf-8")
        script = script.replace('requires-python = ">=3.11"', 'requires-python = ">=3.12,<3.13"')
        script = script.replace('"fastcore<1.11"', '"fastcore==1.10.5", "pyarrow==20.0.0", "huggingface-hub==0.36.2"')
        (path / "tests/test.sh").write_text(script, encoding="utf-8")
        (path / "environment/zuse-isolate-git.sh").write_text(isolation_script.read_text(encoding="utf-8"), encoding="utf-8", newline="\n")
        dockerfile = path / "environment/Dockerfile"
        with dockerfile.open("a", encoding="utf-8", newline="\n") as stream:
            base_commit = records[instance]["base_commit"]
            if len(base_commit) != 40 or any(char not in "0123456789abcdef" for char in base_commit):
                raise ValueError("Invalid SWE-bench base commit.")
            stream.write(f"\nCOPY zuse-isolate-git.sh /opt/zuse-isolate-git.sh\nRUN bash /opt/zuse-isolate-git.sh {base_commit} && rm /opt/zuse-isolate-git.sh\n")
        (path / "provenance.json").write_text(json.dumps(provenance, indent=2), encoding="utf-8")
    print(f"Prepared {len(ids)} official SWE-bench Lite tasks at {output}", flush=True)
    return output
