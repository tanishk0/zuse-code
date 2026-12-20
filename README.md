<div align="center">

# Zuse Code

**A browser-based coding agent that works in an isolated copy of your repository.**

<sub>TypeScript · React · Fastify · Pi SDK · PostgreSQL · Redis · Docker · Harbor · Langfuse</sub>

[▶ Watch the demo (32s)](docs/assets/Zuse-Code-Studio.mp4?raw=true) · [See the results](#evaluation-results) · [Architecture](#architecture) · [Context and memory](#context-engineering-and-memory) · [Run locally](#run-locally)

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

### Background workers

The API saves each task in PostgreSQL before sending its ID through Redis and BullMQ. A separate worker runs the task, so you can close the tab while it works. [How workers claim tasks](docs/operations.md#background-execution)

### Live streaming

The browser shows the agent’s replies, commands and test output as they arrive. If you reconnect, it picks up from the last event you saw without running commands again. [How event replay works](docs/operations.md#streaming-and-reconnects)

### Docker sandboxing

Zuse edits a copy of your project inside a Linux container. Shell commands and tests run there with limits on memory, CPU and network access, leaving your original files untouched. [Sandbox limits and network policy](docs/sandbox-runtime.md)

### Browser previews

The agent can start your app in the sandbox and open it in Chromium. It can click through a form, check console errors and capture screenshots to verify a UI change. [How browser previews work](docs/sandbox-runtime.md#browser-previews)

### Web research

The agent can fetch public documentation and search the web when you configure a search provider. A separate worker handles these requests so search credentials stay outside the sandbox. [Web tools and access settings](docs/operations.md#inside-the-sandbox)

### Parallel investigations

The agent can ask several read-only assistants to investigate different parts of a problem at once. For example, one can trace a failing request while another checks the tests. Only the main agent edits files. [How delegation works](docs/operations.md#background-execution)

### Questions during a task

When the agent needs a decision, it can save a question and pause. You can come back later, answer in the workspace and let the agent continue from where it stopped. [How a task pauses and resumes](docs/operations.md#background-execution)

### State and persistence

Each checkpoint pairs a snapshot of the files with the conversation at that point. After a restart, the agent can resume from the last saved pair without automatically repeating interrupted commands. [How sessions are saved and recovered](docs/session-storage.md)

### Review and publishing

Inspect the diff and test output, then export a patch or approve a GitHub pull request. Approval applies to the exact files you reviewed. Later changes need fresh approval. [Review and GitHub setup](docs/operations.md#review-and-publish)

### Usage limits

Zuse tracks token usage across the main agent and its assistants. You can set hourly and weekly budgets, limit concurrent runs and cap storage for saved projects. [Configure usage limits](docs/operations.md#usage-and-limits)

## Context engineering and memory

We used the **Pi SDK** to manage conversations, call tools and summarize long chats. We built **custom context engineering** on top of Pi to choose what the agent sees before each step. [How Zuse builds context](docs/context-engineering.md#1-what-the-model-sees)

### Project guidance

Zuse reads project instructions from `ZUSE.md` and looks for rules that apply to the file the agent opens. For example, opening a checkout component can bring in your team’s accessibility guidelines. [Write project rules](docs/context-engineering.md#2-project-discovery-and-zusemd)

### Task memory

The agent can keep notes on your requirements, decisions and unfinished work. Even after a long chat gets summarized, it can remember to test the checkout button with a keyboard. [What stays with a task](docs/context-engineering.md#3-task-memory-and-checkpoint-recovery)

### Project memory

The agent can save reusable facts, such as how to run accessibility tests. Other sessions for the same user and project can use those notes without loading earlier chats. [How notes are shared](docs/context-engineering.md#4-project-memory-across-sessions)

### Long tool results

When a test prints thousands of lines, Zuse shows the agent a short preview that highlights likely errors. The agent can read more of the saved log whenever it needs the details. [How Zuse handles large outputs](docs/context-engineering.md#5-large-outputs-compaction-and-limits)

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
