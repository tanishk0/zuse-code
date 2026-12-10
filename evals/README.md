# Agent evals

Harbor runs Zuse in its task containers, applies the time limits, and grades the results. The default is **Zuse Eval v1**: 60 fixed Python repair tasks from HumanEvalFix and QuixBugs. See [the task catalog](catalog/README.md) for provenance, qualification and selection rules.

## Setup

Requires Node >=22.19, uv, Python 3.12, and Docker with Linux containers. Use the repository `.env` for `ZUSE_API_KEY` and model settings.

```powershell
uv sync --project evals --python 3.12 --frozen
npm run eval -- check
```

The first Zuse run prepares a shared Linux tool runtime. It is cached for later runs.
The frozen catalog already records qualification; you do not need to repeat all control runs to start evaluating Zuse.

## Run

```powershell
# Default: six fixed development tasks (three from each source).
npm run eval -- run --label first-check

# Full curated set: 60 tasks, including 10 held out for release checks.
npm run eval -- run --suite zuse-v1 --label baseline-v1

# One task from each source while checking the setup.
npm run eval -- run --limit 1 --label two-task-check
```

One task runs at a time, with a shared **30 RPM** limiter. Curated tasks allow ten minutes of agent time each; agents can finish earlier. A full run can take hours. Graders are bounded and run with preinstalled dependencies. Harbor does not retry tasks. Pi can retry a transient HTTP failure twice before a model response starts, keeping the same agent context. Every HTTP attempt passes through the limiter and counts as a model call; JSON also records HTTP retries and rate-limit responses. A 429 uses `Retry-After`, or a shared 60-second cooldown when no header is supplied. Waiting is cancellable and still counts against the task deadline. NVIDIA can reject requests below the configured RPM; exhausted retries produce **no valid score**, not a 0% benchmark result.

Curated tasks use the pinned image Python directly. The optional legacy SWE-bench Lite suites (`benchmarks-smoke` and `benchmarks`) still activate their prepared `testbed` environment.

## Results

Every new run has its own `evals/runs/<UTC-timestamp>-<unique-id>/` folder:

```text
comparison.md       Readable scores, task results, failure reasons and run comparisons.
summary.json        All task metrics and benchmark totals.
manifest.json       Model, prompt, code version, task IDs and execution limits.
harbor/             Harbor results, verification logs, trajectories and generated patches/files.
tasks/              Frozen benchmark task definitions, including instructions.
*.config.json       Harbor configuration for resuming this run.
runtime.json        Tool versions; the executable archive is shared in .cache/.
```

Metrics: success, reward, execution time, input/output tokens, model/tool calls, failed tool calls and failure reason. JSON includes overall and per-source totals: resolution rate, average reward/time/tokens/calls, tool failure rate and timeout rate. Unknown usage is `null`. Input totals include cached tokens. A failed command or missing library does not automatically make the task an infrastructure failure.

```powershell
npm run eval -- report <run-id>
npm run eval -- resume <run-id>
npm run eval -- run --label next-version --baseline <run-id>
```

Reports automatically compare with earlier compatible runs. Resume skips completed tasks and requires the same code, model, tasks and configuration. After changing the agent, start a new run. Keep its shared runtime cache if it may need resuming. Source copies, provider request journals and duplicate event logs are not saved.

The curated manifest pins benchmark revisions, normalized task hashes, base image digests and test dependency versions. Harbor uploads hidden tests after execution; rollout processes are stopped before grading. First-time image builds still need package downloads. Curated tasks save a text patch and final workspace files, using a temporary before-copy that is removed after capture; Git tasks use Git's binary patch format.

## Development checks

```powershell
npm --prefix evals test
npm run test:eval
# Optional: repeat reference/no-op qualification for the frozen set (Docker, no model calls).
npm run eval -- validate-curated
# Real Harbor/Docker pipeline using a local fake model; no NVIDIA requests:
cd evals
.venv/Scripts/python.exe tests/smoke_pipeline.py
# Probe both curated Python images through Zuse, without solving tasks or using NVIDIA:
.venv/Scripts/python.exe tests/curated_pipeline.py
```

On Linux use `.venv/bin/python`. The small `smoke/fix-sum` fixture is only for testing the integration; its results are separate from benchmark scores.
