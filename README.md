<div align="center">

# Zuse Code

**A browser-based coding agent that works in an isolated copy of your repository.**

<sub>TypeScript · React · Fastify · Pi SDK · PostgreSQL · Redis · Docker · Harbor · Langfuse</sub>

[▶ Watch the demo (32s)](docs/assets/Zuse-Code-Studio.mp4?raw=true) · [See the results](#evaluation-results) · [Explore the architecture](#architecture) · [Run locally](#run-locally)

</div>

Give Zuse a task, watch it edit files and run tests, then review the diff. Close the tab mid-run and come back later. The worker keeps going, and the browser picks up where you left off. You decide whether to export a patch or approve a GitHub pull request.

[![Watch the Zuse Code demo showing a dark-mode request, test output and a CSS diff in the review panel](docs/assets/zuse-code-demo.png)](docs/assets/Zuse-Code-Studio.mp4?raw=true)

<sub>Demo workspace with scripted task data. The benchmark results below come from separate model runs.</sub>

## Evaluation results

**73 of 90 tasks solved (81.1%)** on a curated Python benchmark suite. The clearest gap was repository-level repair. Zuse solved 58 of 60 standalone algorithm tasks and 15 of 30 issues in real repositories.

| Benchmark | Task | Solved | Resolution |
| --- | --- | ---: | ---: |
| [HumanEvalFix](evals/catalog/zuse-v1.md) | Repair a Python function | 30 / 30 | 100% |
| [QuixBugs](evals/catalog/zuse-v1.md) | Fix a faulty algorithm | 28 / 30 | 93.3% |
| [SWE-bench Lite](evals/catalog/harness-v1.md) | Locate and fix a reported bug in a repository | 15 / 30 | 50.0% |

**Baseline** · NVIDIA Nemotron 3.5 Super VL 120B · `zuse-core-v8` · 17–19 December 2026

The 17 unresolved tasks include 14 that failed checks, one timeout and two verifier errors. All 90 selected tasks count toward the reported rate. The current `v9` context changes have yet to be measured against this baseline.

[Explore all 90 results](docs/baseline.csv) · [View the Langfuse dashboard](docs/assets/langfuse-overview.png)

<details>
<summary><strong>How a rate-limit investigation uncovered a grading bug</strong></summary>

Two pytest tasks received 25 HTTP 429 responses between them. Both scored zero. The verifier logs showed that reinstalling pytest from a shallow Git checkout produced version `0.1.dev1`. The test runner rejected that version before it ran the checks.

After restoring each image’s pytest version, fresh attempts encountered zero 429s. One passed 11 of 12 checks and the other passed 32 of 33. Both still scored zero, but the failures now pointed to specific code defects. One fix printed a relative path where the test required an absolute path.

The baseline uses the two corrected attempts and retains the other 88 results. The reliability dashboard keeps all 92 attempts. Two other tasks, `pytest-11148` and `astropy-14995`, lack trustworthy verification and are excluded from paired comparisons.

[Verifier setup](evals/zuse_harbor/swebench_lite.py) · [Scoring logic](evals/zuse_harbor/observability.py)

</details>

<details>
<summary><strong>View the Langfuse dashboards</strong></summary>

Harbor runs each task in Docker and grades the patch. The original traces were imported from saved runs. New evaluations use the Langfuse SDK to stream model and tool activity, then attach scores after verification. The comparison matches tasks by checksum and tracks regressions, new solves, token usage and execution time.

[![Langfuse evaluation overview showing 90 tasks, 73 solved and 88 usable verifications](docs/assets/langfuse-overview.png)](docs/assets/langfuse-overview.png)

[Open the failure analysis dashboard screenshot](docs/assets/langfuse-failures.png) · [Read the evaluation guide](evals/README.md)

</details>

## Architecture

The browser follows a run through a stream of saved events. A separate worker owns execution, so a dropped connection never requires the browser to issue the same command twice.

```mermaid
flowchart LR
    UI[React workspace] -->|Instruction| API[Fastify API]
    API -->|Run and outbox| PG[(PostgreSQL)]
    PG -->|Pending work| D[Dispatcher]
    D -->|Run ID| Q[BullMQ / Redis]
    Q --> W[TypeScript worker]
    W -->|Pi SDK| M[Model gateway]
    W -->|Tool calls| S[Docker sandbox]
    W -->|Git checkpoints| B[(RustFS / S3)]
    W -->|Events and history| PG
    PG -->|Ordered events| API
    API -->|Server-sent events| UI
```

### Three decisions behind the agent

**1. Save the work before queueing it.** The API writes the run and its queue notification in one PostgreSQL transaction. If Redis is unavailable, the dispatcher can retry. A session lock and renewable lease prevent a stale worker from publishing checkpoints after another worker takes over. [Run lifecycle](src/jobs/runs.ts) · [Event replay](src/api/stream.ts)

**2. Give the model a way back to the evidence.** A long test log can crowd out the original task. Zuse keeps a preview and a reference to the full output. The agent can retrieve details with `readOutput` and record constraints or unfinished work with `updateTask`. The context manager selects relevant project guidance before each model call. [Context manager](src/context/manager.ts) · [Design and trade-offs](docs/context-engineering.md)

**3. Tie approval to the exact code reviewed.** The worker runs file, shell and Chromium tools in a Linux container. A checkpoint pairs a Git snapshot with the corresponding conversation state. If the code changes after review, publishing the new snapshot requires fresh approval. [Sandbox runtime](docs/sandbox-runtime.md) · [Checkpoint recovery](docs/session-storage.md) · [Publishing worker](src/publishing/worker.ts)

## Run locally

You need Node.js 22.19+, npm, Git, Docker Compose with Linux containers, and a tool-capable model with an OpenAI-compatible endpoint. GitHub and Langfuse are optional for the app.

```sh
npm ci --ignore-scripts
npm run infra:up
npm run setup:local
```

Set `ZUSE_API_KEY` and `ZUSE_MODEL` in the generated `.env`. Set `ZUSE_BASE_URL` if you use a provider other than NVIDIA. [Model settings and limits](docs/operations.md#2-connect-a-model)

```sh
npm run sandbox:build
npm run build
npm start
```

Open [localhost:3001](http://127.0.0.1:3001) and sign in with the generated `ZUSE_API_TOKEN`. Start a task with **Ctrl+K** or **⌘K**, choose the included [fixture](examples/fixture), and try this request.

> Add a test to `sum.test.mjs` for adding zero on either side. Run `node --test sum.test.mjs`. Leave `sum.mjs` unchanged.

Open **Review** to check the one-file diff and test output. **Export patch** saves the change while the original fixture stays untouched.

> [!IMPORTANT]
> Zuse runs locally for private development. Your configured model provider receives the prompt and selected project content. Remove secrets before importing a workspace and keep the API on loopback. [Isolation and network policy](docs/operations.md#inside-the-sandbox)

## Verify

| Command | What it checks |
| --- | --- |
| `npm run typecheck` | Server and web client types |
| `npm test` | Agent loop, context selection, cancellation and other unit tests |
| `npm run test:eval` | Evaluation bridge, provider retries and rate limiting |
| `npm run eval:smoke` | Docker execution, grading and resume with a scripted model |
| `npm run eval` | Full 90-task suite with real model requests that may incur charges |

The Harbor commands require Python 3.12 and `uv`. See the [evaluation setup](evals/README.md#first-run-without-an-api-key) for dependencies and the [local test guide](docs/local-testing.md) for Windows and integration tests.

[Development and operations](docs/operations.md) · [Code map](docs/operations.md#explore-the-code) · [GitHub App setup](docs/operations.md#github-app-setup) · [Engineering review](docs/engineering-review.md)
