# Zuse evaluations with Harbor

Harbor **0.28.0** owns task provisioning, deadlines, verification, trial results and resume state. Zuse's existing Pi **1.8.0** loop runs on the controller. Its seven tools execute only in Harbor's provisioned environment, using Pi's actual tool definitions. The evaluator never calls `DockerSandbox.create`, `SavedSession`, the production API or publishing workflows.

## Setup

Requires Node >=22.19, npm, Git, uv, Python 3.12, and Docker Desktop with Linux containers (or a Linux Docker engine). v1's portable tool runtime supports **Linux x64/glibc**, with bash and tar in task images. Python, Node, Git, ripgrep and fd need not be installed in benchmark images; non-Git tasks receive an explicit patch-unavailable record and a bounded workspace copy.

From the repository root:

```powershell
npm ci --ignore-scripts
uv sync --project evals --python 3.12 --frozen
npm run eval -- prepare-runtime
npm run eval -- check
```

The ignored repo `.env` supplies `ZUSE_API_KEY`, `ZUSE_MODEL`, `ZUSE_BASE_URL`, `ZUSE_CONTEXT_WINDOW` and `ZUSE_MAX_OUTPUT_TOKENS`. Credentials remain on the controller. They are never injected into task containers or saved in the manifest.

The tool runtime downloads Node **22.19.0**, ripgrep **15.1.0** and fd **10.3.0**, verifies their official SHA-256 digests, installs the existing sandbox's locked npm dependencies for Linux, and archives the tool executor. Its archive hash is checked before every trial. Preparation requires internet; task runtime installation does not. The runtime is separate from benchmark source and contains no provider credentials.

## Validate before benchmarks

`smoke/fix-sum/` is a tiny Harbor task for checking the evaluation pipeline itself. It verifies tool routing, grading, token/call counting, cancellation and resume with a predictable answer. It is selected only by the `smoke` and `timeout-smoke` suites; its results are never included in SWE-bench Lite or Terminal-Bench scores. The scripted test uses a local fake model endpoint, so it does not spend NVIDIA requests.

```powershell
npm run test:eval
npm --prefix evals test
cd evals
.venv/Scripts/python.exe tests/smoke_pipeline.py
cd ..
npm run eval -- run --suite smoke --agent nop --label negative-control
npm run eval -- run --suite smoke --agent oracle --label positive-control
npm run eval -- run --suite smoke --label nvidia-live-smoke
```

On Linux, replace `.venv/Scripts/python.exe` with `.venv/bin/python`. The scripted smoke uses a local deterministic model endpoint with the **real Zuse loop, Harbor and Docker**. It exercises all seven tools, a failed command and recovery, exact token/call totals, hidden-test absence during rollout, cleanup of a detached test-reading process, new-file patch capture, and resuming completed work without another model call. It does not spend provider tokens.

`timeout-smoke` imposes a ten-second agent deadline for cancellation/failure-classification checks. A failed agent task is a recorded benchmark outcome, not necessarily a CLI failure; inspect `summary.json`. CLI errors and interrupted runs exit nonzero.

## Benchmark suites

```powershell
# One fixed task from each benchmark; agent deadline capped at five minutes.
npm run eval -- run --suite benchmarks-smoke --agent oracle --label benchmark-controls
npm run eval -- run --suite benchmarks-smoke --label first-benchmark-smoke
# Run only one benchmark from a suite.
npm run eval -- run --suite benchmarks-smoke --benchmark terminal-bench-2-1

# Full benchmark task sets, only after smoke verification.
npm run eval -- run --suite benchmarks --label baseline-v1
```

`--limit N` limits each benchmark for development. Keep development subsets fixed; do not report them as full benchmark scores. Each benchmark receives a separate Harbor job and resolution rate. There is one scored sample per task and no automatic task retries, including infrastructure retries; this avoids extra solution attempts or discarded evidence. Infrastructure failures remain recorded and visible.

**SWE-bench Lite:** Harbor's catalogs currently do not provide a Lite entry. The evaluator reuses the official Harbor SWE adapter at commit `5e117052dfa4a6262c93fc5d5655473b0ce38969`, substituting the official 300-task Lite test split at revision `b0dde1093fe417d83b7184254edf8199c1f0dff5`. Grading remains the upstream SWE-bench parser and test logic. Generated tasks record upstream file hashes. Changes are task identity, the Lite loader, disabling agent networking, pinning parser Python/compatibility dependencies, and limiting Git's object graph to the exact base commit/tree (the original commit ID is preserved for verification). This removes other branches, reflogs and future/reference objects. Windows metadata generation bypasses SWE-bench's eager Linux-runner package imports; the real unmodified constants/test-spec modules run, and grading executes in Linux. Generated task packages are copied into each experiment.

**Terminal-Bench 2.1:** the canonical `terminal-bench/terminal-bench-2-1` dataset is pinned by content hash `sha256:7d7bdc1cbedad549fc1140404bd4dc45e5fd0ea7c4186773687d177ad3a0699a` (revision 6, 89 tasks). Harbor downloads the task packages. Network/resource defaults come from the pinned tasks. The smoke suite explicitly caps agent time; the full suite preserves benchmark deadlines.

Task packages and configuration are frozen locally. Task images may still reference upstream mutable image tags or download external dependencies. Inspect the saved environment/build logs and upstream verifier health before interpreting a score; a frozen task package alone does not make an external package registry immutable.

## Limits

The default is **30 requests per rolling 60 seconds**, below the NVIDIA key's **40 RPM** cap. `--rpm` accepts 1–39. Admission is at the HTTP fetch boundary, applies to compaction and other calls through the registered model stream, disables SDK retries, and persists timestamps and `Retry-After` cooldowns across tasks, processes and resumed runs. Waiting is cancellable and its duration is recorded. A controller file lock permits only one evaluator invocation at a time.

This counts requests from these evaluators. Other applications using the same NVIDIA key consume the same provider quota independently; leave the ten-request headroom or use a dedicated key.

## Results, comparisons and resume

```powershell
npm run eval -- resume <run-id>
npm run eval -- report <run-id>
npm run eval -- run --suite benchmarks-smoke --baseline <run-id> --label experiment-2
```

Each run stays under ignored `evals/runs/<run-id>/`:

```text
manifest.json            # model/config, commits, source hash, limits and benchmark identities
runtime.tar.gz           # complete pinned executable tool runtime, for Zuse runs
tasks/                   # full frozen task packages; controller-only hidden assets
*.config.json            # saved Harbor job configuration
harbor/<benchmark>/      # native job/trial results, locks, logs and verifier artifacts
  <trial>/agent/         # native Pi history, ATIF trajectory, request/context journal,
                         # Zuse extension metrics, generated patch or explicit N/A reason
interrupted-attempts/    # evidence preserved before Harbor replaces incomplete attempts
summary.json
comparison.md
checksums.json
```

New runs store source version metadata (commit, content hash and uncommitted-change flag), without copying the Zuse project or saving a source diff. Saved metrics, task identities and settings are sufficient to compare today's run with a run after future agent changes. Commits identify saved code versions; without a source snapshot or diff, uncommitted code cannot be recovered from the run archive. Historical run archives are retained as recorded.

Completed trial results are reused by Harbor, including legitimate failures and timeouts. Interrupted tasks restart; mid-command agent continuation is not promised. Resume of the same interrupted experiment requires unchanged source, Harbor version, model configuration, frozen tasks and job configuration. After changing the agent, start a new experiment and compare it with the earlier run; comparison does not require the old source files. Each Zuse run includes its runtime archive. Cache contents and run outputs are not committed or automatically deleted.

Reports compare with the explicit baseline and latest compatible completed experiment for the same agent. Without an explicit baseline, the earliest compatible completed experiment with valid verifier rewards for every task is used. Oracle/nop controls do not automatically become Zuse baselines. Infrastructure-invalid runs remain available as previous experiments but do not automatically become baselines. Compatibility requires matching task content, reward rules and execution budgets, including RPM. Models/prompts/agent code may differ intentionally. Reports show score deltas only for complete compatible runs, plus newly solved/regressed task IDs and efficiency changes. Incompatible explicit baselines are labeled and only matching task checksums are compared.

## Metric definitions

Harbor rewards, validity policies, timings and artifacts are authoritative. Zuse supplies usage/call counts through `AgentContext` and captures complete provider context separately from truncated UI events. Provider token totals include cached input; unknown/incomplete usage is `null`, with reported-task coverage. Placeholder model prices are never reported as billed cost.

- Resolution rate: solved / planned tasks, separately for each benchmark. Partial runs are provisional lower bounds and include coverage.
- Success requires a valid verifier reward meeting the suite's explicit threshold (default `reward >= 1`).
- Average reward uses valid rewards. Average tokens/time/calls use known values and expose coverage.
- Tool failure rate: failed completed tool calls / completed tool calls; in-flight calls are recorded by the difference from started calls.
- Timeout rate: agent-timeout tasks / completed tasks. Agent timeouts remain failures. Infrastructure and verifier timeouts retain separate classifications.
- A secondary resolution rate excludes confirmed infrastructure/configuration/benchmark-invalid tasks, with denominator counts shown.

Agent, infrastructure, configuration, benchmark and unknown failures remain distinct. Raw Harbor exceptions and reward-validity flags are retained. Markdown, JSON and terminal output are the v1 interface.

## Verifier boundary

Harbor uploads `tests/` only after the Zuse rollout. Zuse never receives the task package, reference solution or controller artifacts. Setup rejects reserved `/tests`, `/solution` and `/solutions` paths already present in the image and rejects task build contexts containing reserved hidden-asset directories. Before grading, the controller stops the Node agent and reaps processes created during rollout, including descendants that detached from their original process group. Cleanup failure prevents grading.

This is **temporal isolation** for canonical shared-environment benchmark verifiers. It is not a claim of tamper-proof grading against a malicious root agent. Image contents and benchmark-specific leakage still need review; public benchmark reference solutions cannot be made secret on the public internet. Existing task network policies are retained for Terminal-Bench. The recorded cleanup policy removes rollout-created background services too; tasks requiring a newly started service during grading need task-specific treatment and parity checks before interpreting their scores. Separate verifier environments require task-specific artifact transfer and parity validation; they are not enabled globally because a fresh verifier does not inherit arbitrary Terminal-Bench filesystem/runtime changes.
