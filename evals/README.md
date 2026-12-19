# Agent evals

Harbor runs each task in Docker, enforces time limits and grades the result. By default, Zuse runs **six development tasks** from the 60-task [Zuse Eval v1 catalog](catalog/README.md).

## First run without an API key

Run all commands from the **repository root** in a Git checkout. Install Node.js 22.19+ with npm, Git, uv and Docker with a running Linux engine. The tool runtime targets Linux x86-64. Use Python 3.12 for the controller (uv can install it). You can leave the Zuse app, database and worker stopped.

```powershell
# Install dependencies once. Skip npm ci if the root dependencies are already installed.
npm ci
uv sync --project evals --python 3.12 --frozen

# Run one local fixture with a scripted model, then verify resume.
npm run eval:smoke
```

Look for `Harbor smoke passed`. This exercises all eight tools, grading and reporting without contacting a model provider. A cold run needs internet access for dependencies, Docker images and the Linux tool binaries. Packing the runtime can take a few minutes. Subsequent runs reuse it.

## Run with your model

Set `ZUSE_MODEL` to a tool-capable model ID and `ZUSE_API_KEY` to its key in the repository root `.env` or your shell. The default `ZUSE_BASE_URL` is `https://integrate.api.nvidia.com/v1`. For another compatible endpoint, set its base URL too. See [the example settings](../.env.example) for token limits. Existing shell variables take precedence.

```powershell
npm run eval -- check
```

Confirm the Linux engine is ready, the model is correct and `API key configured: True` appears. This checks local settings only. The following commands make real model requests and may incur charges. Pick one to start.

```powershell
# Two tasks total. --limit applies separately to HumanEvalFix and QuixBugs.
npm run eval -- run --limit 1 --label two-task-check

# Default six tasks, three per source.
npm run eval -- run --label first-check

# All 60 curated tasks, including 10 held out for release checks.
npm run eval -- run --suite zuse-v1 --label baseline-v1
```

Keep the `--` after `eval` so npm forwards the flags. Run one experiment at a time. The curated catalog is already qualified. You can skip `validate-curated` during setup.

## Troubleshooting

| Symptom | What to do |
| --- | --- |
| Missing `tsx` or a Node package | Run `npm ci` from the root with dev dependencies enabled. |
| `uv` is missing or Python setup failed | Install uv, reopen your terminal and rerun the sync command above. |
| Docker unavailable | Start Docker Desktop in Linux containers mode. Check that `docker info --format "{{.OSType}}"` prints `linux` in the same terminal. |
| Interrupted build, missing `runtime-*.tar.json` or a corrupt runtime | Run `npm run eval -- prepare-runtime` to verify or rebuild the cached archive, then start a new run. Keep the rest of `evals/.cache` for existing experiments. |
| Empty run folder or incomplete preparation | Start a new run. Resume requires a ready `manifest.json`. |
| Source changed on resume | The runner fingerprints the whole checkout, including documentation and uncommitted files. Start a new experiment after edits. |
| No valid score | Open `comparison.md` for the failure reason. See the retry instructions below for infrastructure failures. |

## Larger runs

```powershell
# Run all 90 tasks in 9 batches of 10 with a five-minute pause between batches.
npm run eval -- run --suite zuse-extended-v1 --batch-size 10 --batch-interval 300
```

The suite includes 60 function repairs and 30 SWE-bench Lite repository tasks. Tasks run one at a time with a shared **30 RPM** limit. Failed tasks count toward the batch size. The runner skips the pause after the last batch and starts a fresh batch on resume.

Curated tasks allow ten minutes of agent time each; agents can finish earlier. A full run can take hours. Graders are bounded and run with preinstalled dependencies. Harbor does not retry tasks. Pi can retry a transient HTTP failure twice before a model response starts, keeping the same agent context. Every HTTP attempt passes through the limiter and counts as a model call; JSON also records HTTP retries and rate-limit responses. A 429 uses `Retry-After`, or a shared 60-second cooldown when no header is supplied. This request-level waiting still counts against the task deadline. NVIDIA can reject requests below the configured RPM; exhausted retries produce **no valid score**, not a 0% benchmark result. If throttling continues, increase `--batch-interval` or lower `--rpm`.

Curated tasks use the pinned image Python directly. The optional legacy SWE-bench Lite suites (`benchmarks-smoke` and `benchmarks`) still activate their prepared `testbed` environment.

[Harness v1](catalog/harness-v1.md) covers 12 repositories. The catalog records the selection rationale, diagnostic tags and hashes of the reviewed issue text and tests. These tasks may require large image downloads and have 3,000-second agent and verifier limits. Diagnostic metadata stays out of the agent instructions.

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

Use the folder name printed by the runner. In PowerShell, enter it once when prompted and choose the command you need.

```powershell
$runId = Read-Host "Run ID"
npm run eval -- report $runId
npm run eval -- resume $runId
npm run eval -- resume $runId --retry-failed
npm run eval -- resume $runId --retry-failed --limit 32
npm run eval -- run --label next-version --baseline $runId
```

Reports automatically compare with earlier compatible runs. Resume skips completed tasks and requires the same code, model, tasks and configuration. After changing the agent, start a new run. Keep its shared runtime cache if it may need resuming. Source copies, provider request journals and duplicate event logs are not saved.

Once the original process exits, use `resume --retry-failed` to rerun only infrastructure failures without a valid score. This leaves unstarted tasks, valid scores (including zero), agent timeouts, and grader and configuration errors alone. The optional `--limit` picks the oldest failures across all benchmarks. Each invocation selects from the current results, so the set can change after a retry.

Retries start each selected task from scratch and use model calls. The same run's `summary.json` and `comparison.md` show one result per task, using the latest completed attempt. Superseded trial folders are kept under `failed-attempts/` and excluded from report totals. If interrupted normally, unfinished retries retain the prior failure. Use plain `resume` separately to finish unstarted tasks.

QuixBugs grader revision 2 compares the submitted fix with a protected original, rather than the agent's editable working file. Historical run results stay unchanged. Corrected task hashes differ, so establish a fresh baseline instead of treating old and new grading as directly comparable.

The curated manifest pins benchmark revisions, normalized task hashes, base image digests and test dependency versions. Harbor uploads hidden tests after execution; rollout processes are stopped before grading. First-time image builds still need package downloads. Curated tasks save a text patch and final workspace files, using a temporary before-copy that is removed after capture; Git tasks use Git's binary patch format.

## Tool environment

Zuse runs the six file tools plus `exec_command` and `write_stdin`. Bash retains the working directory, variables and functions between calls. Use `isolated: true` for a fresh process. Up to three foreground commands can stay active. Harbor controls the workspace, network and deadline. The process guard stops rollout processes before verification. Browser, package proxy, GitHub and session recovery workflows have separate application tests.

## Development checks

```powershell
# Python unit tests and TypeScript bridge and rate limiter tests.
npm --prefix evals test
npm run test:eval

# Docker integration checks with a scripted local model.
npm run eval:smoke
uv run --project evals --frozen python evals/tests/curated_pipeline.py

# Optional reference and no-op controls for the frozen set. No model calls.
npm run eval -- validate-curated

# Replay a saved QuixBugs run against the immutable-original grader.
$runId = Read-Host "Run ID"
uv run --project evals --frozen python evals/tests/quixbugs_grader_pipeline.py $runId
```

The curated integration probe deliberately leaves both bugs unfixed. Two valid zero rewards are expected. Scripted checks are excluded from performance comparisons.
