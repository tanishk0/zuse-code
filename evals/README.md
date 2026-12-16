# Agent evals

Harbor runs Zuse in its task containers, applies the time limits, and grades the results. The default is **Zuse Eval v1**: 60 fixed Python repair tasks from HumanEvalFix and QuixBugs. See [the task catalog](catalog/README.md) for provenance, qualification and selection rules.

## Setup

Requires Node >=22.19, uv, Python 3.12, and Docker with Linux containers. Use the repository `.env` for `ZUSE_API_KEY` and model settings.

```powershell
uv sync --project evals --python 3.12 --frozen
npm run eval -- check
```

The first Zuse run prepares a shared Linux tool runtime. It is cached for later runs.
The controller exposes the six file tools plus Zuse's production `exec_command`
and `write_stdin`. Default calls reuse Bash across commands, including the
working directory, variables and functions. Use `isolated: true` for a fresh
process. A task-local process keeps up to three running commands alive between
calls, including while other tools run. Harbor owns the workspace,
prepared dependencies, network policy and deadline. The process guard removes
rollout processes before verification. Browser, package proxy, GitHub and session
recovery workflows are covered separately by application tests.
Start a fresh baseline for this shell interface. The comparison signature
separates it from older Bash-only runs.
The frozen catalog already records qualification; you do not need to repeat all control runs to start evaluating Zuse.

## Run

```powershell
# Default: six fixed development tasks (three from each source).
npm run eval -- run --label first-check

# Full curated set: 60 tasks, including 10 held out for release checks.
npm run eval -- run --suite zuse-v1 --label baseline-v1

# Batches of 10 with a five-minute pause between batches.
npm run eval -- run --suite zuse-v1 --batch-size 10 --batch-interval 300

# 30 additional repository tasks selected to expose agent/harness weaknesses.
npm run eval -- run --suite harness-v1 --batch-size 10 --batch-interval 300

# Existing 60 function repairs plus the new 30 repository tasks.
npm run eval -- run --suite zuse-extended-v1 --batch-size 10 --batch-interval 300

# One task from each source while checking the setup.
npm run eval -- run --limit 1 --label two-task-check
```

One task runs at a time, with a shared **30 RPM** limiter. By default, the runner pauses **60 seconds after every 10 tasks**, including failed tasks, before starting the next batch. Batches span benchmark sources; there is no pause after the final task. Change these with `--batch-size` and `--batch-interval` (seconds), or use `--batch-interval 0` to disable pauses. Batch pauses are cancellable and happen before environment setup, outside the agent's time limit. The settings are saved in the manifest and used on resume; resume starts a fresh batch of the remaining tasks. Older experiments without batch settings retain their original behavior.

Curated tasks allow ten minutes of agent time each; agents can finish earlier. A full run can take hours. Graders are bounded and run with preinstalled dependencies. Harbor does not retry tasks. Pi can retry a transient HTTP failure twice before a model response starts, keeping the same agent context. Every HTTP attempt passes through the limiter and counts as a model call; JSON also records HTTP retries and rate-limit responses. A 429 uses `Retry-After`, or a shared 60-second cooldown when no header is supplied. This request-level waiting still counts against the task deadline. NVIDIA can reject requests below the configured RPM; exhausted retries produce **no valid score**, not a 0% benchmark result. If throttling continues, increase `--batch-interval` or lower `--rpm`.

Curated tasks use the pinned image Python directly. The optional legacy SWE-bench Lite suites (`benchmarks-smoke` and `benchmarks`) still activate their prepared `testbed` environment.

The new [Harness v1 selection and review](catalog/harness-v1.md) contains 30 SWE-bench Lite tasks across 12 repositories. These add async handlers, database routing, import/path isolation, CLI contracts, serialization, array semantics, composition and documentation builds. Selection followed a read-only review of 60 shortlisted issues and verifier evidence, with reasons for every inclusion and exclusion. **These 30 have not had local oracle/no-op qualification or agent runs.** Their original issues and tests stay unchanged; reviewed text/test hashes are checked before preparation. Diagnostic tags and harness signals are retained in manifests and JSON reports, outside agent instructions. Use `--suite harness-v1 --limit 1` for a small setup check later. Repository tasks retain the adapter's 3,000-second agent/verifier limits and may require large image downloads.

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
npm run eval -- resume <run-id> --retry-failed
npm run eval -- resume <run-id> --retry-failed --limit 32
npm run eval -- run --label next-version --baseline <run-id>
```

Reports automatically compare with earlier compatible runs. Resume skips completed tasks and requires the same code, model, tasks and configuration. After changing the agent, start a new run. Keep its shared runtime cache if it may need resuming. Source copies, provider request journals and duplicate event logs are not saved.

Once the original process exits, use `resume --retry-failed` to rerun only infrastructure failures without a valid score. This leaves unstarted tasks, valid scores (including zero), agent timeouts, and grader and configuration errors alone. The optional `--limit` picks the oldest failures across all benchmarks. Each invocation selects from the current results, so the set can change after a retry.

Retries start each selected task from scratch and use model calls. The same run's `summary.json` and `comparison.md` show one result per task, using the latest completed attempt. Superseded trial folders are kept under `failed-attempts/` and excluded from report totals. If interrupted normally, unfinished retries retain the prior failure. Use plain `resume` separately to finish unstarted tasks.

QuixBugs grader revision 2 compares the submitted fix with a protected original, rather than the agent's editable working file. Historical run results stay unchanged. Corrected task hashes differ, so establish a fresh baseline instead of treating old and new grading as directly comparable.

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
# Replay saved QuixBugs submissions against the immutable-original grader (no model calls):
.venv/Scripts/python.exe tests/quixbugs_grader_pipeline.py <run-id>
```

On Linux use `.venv/bin/python`. The small `smoke/fix-sum` fixture is only for testing the integration; its results are separate from benchmark scores.
