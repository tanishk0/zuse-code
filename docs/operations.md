# Zuse Code · Local development and operations

[Project overview](../README.md) · [Run locally](#run-locally) · [Recovery](#state-and-recovery) · [Testing](#testing-and-evaluations)

## Run locally

You need **Node.js 22.19+**, npm, Git and a running Docker engine with Compose v2 and Linux containers. Have a key and model ID for an OpenAI-compatible endpoint that supports tool calls. Choose a vision-capable model for screenshots and image attachments.

### 1. Prepare the services

From the repository root, run the following commands.

```sh
npm ci --ignore-scripts
npm run infra:up
npm run setup:local
```

Compose starts PostgreSQL, Redis and RustFS. [Local setup](../src/setup-local.ts) fills in missing settings in `.env`, generates private development credentials, applies migrations and prepares the checkpoint bucket. It preserves existing values.

### 2. Connect a model

Add or update these entries in the root `.env`. Replace both placeholders and adjust the limits to match your model. NVIDIA is the default endpoint.

```dotenv
ZUSE_API_KEY=your-provider-key
ZUSE_MODEL=your-tool-capable-model-id
ZUSE_BASE_URL=https://integrate.api.nvidia.com/v1
ZUSE_CONTEXT_WINDOW=32768
ZUSE_MAX_OUTPUT_TOKENS=4096
```

Keep `ZUSE_MAX_OUTPUT_TOKENS` below `ZUSE_CONTEXT_WINDOW`. Changes to these five file settings take effect on the next run, including in existing sessions. Explicit environment overrides take precedence. Restart the app after changing infrastructure, authentication or worker settings.

### 3. Build and start

```sh
npm run sandbox:build
npm run build
npm start
```

Open **[127.0.0.1:3001](http://127.0.0.1:3001)**. Sign in with the generated **`ZUSE_API_TOKEN`** from `.env`. Keep `ZUSE_API_KEY` on the server. The browser stores the development token in the current tab.

### 4. Try a real change

Start a task with **Ctrl+K** or **⌘K**, select **fixture**, and try this prompt.

> Add a test to `sum.test.mjs` that checks adding zero on either side. Run `node --test sum.test.mjs` and report the result. Leave `sum.mjs` unchanged.

Watch the tool output, then open **Review**. Expect a one-file diff and a passing test run. Use **Export patch** to take the change out of the session. The original [fixture](../examples/fixture) stays untouched.

<details>
<summary><strong>Use your own local project</strong></summary>

Set `ZUSE_WORKSPACES_JSON` in `.env` and restart the app. This replaces the default alias map. Paths can be absolute or relative to the repository root.

```dotenv
ZUSE_WORKSPACES_JSON={"fixture":"examples/fixture","my-app":"../my-app"}
```

Select `my-app` in a new task. A session imports a snapshot, so later host edits require a fresh import. Choose a directory you trust and remove secrets first. Import filters exclude common sensitive paths such as `.env*` and `.ssh` but cannot detect every secret.

</details>

<details>
<summary><strong>Restart, develop or troubleshoot</strong></summary>

- **Next launch** — Start Docker and run `npm start`. The [supervisor](../src/start-local.ts) brings up Compose, checks for the sandbox image, applies migrations, initializes storage and restarts exited API and worker processes.
- **Shutdown** — Press Ctrl+C, then run `npm run infra:down` to stop the supporting services. Named volumes retain saved sessions.
- **Hot reload** — Keep `npm start` running and run `npm run ui` in a second terminal. Open [Vite on port 5173](http://127.0.0.1:5173). Rebuild with `npm run build:ui` to update the UI served on port 3001.
- **Separate processes** — After setup and build, run `npm run api` and `npm run worker` in separate terminals in place of the supervisor. Apply new migrations with `npm run db:migrate`.
- **Startup stalls** — Check `docker compose -p zuse-code ps`. The local ports are 54329 for PostgreSQL, 16379 for Redis and 9000/9001 for RustFS. Check older `REDIS_URL` values against `redis://127.0.0.1:16379`.
- **Tasks stay queued** — [Health](http://127.0.0.1:3001/healthz) checks the API. [Readiness](http://127.0.0.1:3001/readyz) also checks storage, database, worker availability through Redis and the sandbox image. Check worker logs for the run ID.

</details>

## How a run works

A **session** owns a workspace and its history. A **run** processes one instruction. A **checkpoint** pairs a version of the files with a position in the conversation.

```mermaid
flowchart LR
    UI[React workspace] -->|Instruction| API[Fastify API]
    API -->|Run and outbox| DB[(PostgreSQL)]
    DB -->|Pending work| D[Dispatcher]
    D -->|Run ID| Q[Redis / BullMQ]
    Q --> W[Worker · Pi SDK]
    W -->|Tool calls| S[Docker sandbox]
    W --> G[Model gateway]
    G <-->|Streaming| M[Model provider]
    W -->|History and events| DB
    W -->|Git bundles| B[(RustFS / S3)]
    DB -->|Ordered events| API
    API -->|Server-Sent Events| UI
```

### Background execution

1. **Accept.** The [API](../src/api) saves the run and a pending queue notification in one PostgreSQL transaction, then returns HTTP 202. The worker dispatcher retries delivery if Redis is unavailable.
2. **Claim.** BullMQ carries only the run ID. The [worker](../src/jobs) takes a session lock and claims the run with a renewable lease. Duplicate deliveries cannot start a second agent for the same run. A worker that loses its lease can no longer publish checkpoints.
3. **Act.** The [Pi agent](../src/agent.ts) restores context, streams a model response, executes requested tools and feeds results back into the loop. The worker holds credentials and runs the agent. Docker executes workspace tools.
4. **Pause or finish.** If a decision is missing, `askUser` saves a question and pauses the task. Answering continues from saved state. You can also stop an active run. A finished run records an outcome, so check the test output and diff before accepting changes.

The parent can [delegate](../src/tools/delegate.ts) up to five investigations per run by default. Each investigator has its own conversation and read-only file inspection tools. They can work concurrently within the same provider budget. Only the parent edits files and saves checkpoints.

### Streaming and reconnects

The [model gateway](../src/quotas/gateway.ts) streams provider responses to Pi. Zuse converts them into [display events](../src/events.ts) for assistant text, tool starts, partial output, completions, retries, questions and final status. The timeline excludes private reasoning blocks and raw provider payloads.

The [SSE endpoint](../src/api/stream.ts) reads persisted events in sequence. If the browser last saw event 42, it can request `GET /runs/:id/events?after=42` with `Accept: text/event-stream`. The [React session hook](../web/src/features/sessions/hooks/useSession.ts) merges events by sequence, pages older runs and reconnects to active work. Refreshing the page replays **events** without executing commands again. An API restart leaves the separate worker running.

## Context engineering and memory

We used the **Pi SDK** to manage the conversation, call tools and summarize long chats.

We built **custom context engineering** on top of Pi. Before each step, Zuse picks the project details, instructions and recent results that will help the agent decide what to do next.

- **Learn the project.** Zuse checks which scripts are available and reads `ZUSE.md`. When the agent opens a file, Zuse looks for guidance specific to that folder or file type.
- **Bring in instructions when needed.** For example, when the agent starts working on a web page, Zuse can remind it how to check the result in a browser.
- **Keep track of the task.** The agent can record your requirements, decisions and unfinished work. Zuse also tracks recent edits and command results so those details can survive a long chat.
- **Remember useful facts across sessions.** The agent can save project notes for the same user and project. Other sessions can use those notes while chats and command logs stay private to each session.
- **Make long logs easier to use.** If a test prints thousands of lines, Zuse shows a short preview with likely errors. The agent can read more of the saved output when it needs the details.

For example, if you ask the agent to fix a checkout button without breaking keyboard navigation, it can keep that requirement in its task notes, pick up the project's accessibility rules and find the failing test even after Pi summarizes the chat.

See [how Zuse selects context and saves memory](context-engineering.md) for examples and implementation details.

## Inside the sandbox

Each coding workspace lives at `/workspace` in a Linux container. The image includes Node.js, Python, GCC, Java, Go, Rust, .NET, Bash, Git, ripgrep and Chromium.

| Capability | How it works |
| --- | --- |
| Files and terminals | Read, search, list, write and edit files. `exec_command` reuses Bash state across commands. `write_stdin` supplies input or collects output and exit status from running programs. Up to three shell sessions can stay open. |
| Dependencies | `installDependencies` validates a root npm project, downloads public packages with scripts disabled, then rebuilds offline. Reusable dependencies live in a session volume. Private registries and npm workspaces are unsupported by this installer. |
| Browser verification | Start a local preview, inspect element references, click, type, scroll, read console errors and capture screenshots. Chromium runs inside the sandbox without publishing a host port. |
| Images and research | Attach or paste up to four PNG, JPEG or WebP images totaling 5 MB. Worker-side `webFetch` retrieves public pages. Search requires `ZUSE_BRAVE_SEARCH_API_KEY` or `ZUSE_TAVILY_API_KEY`. `downloadAsset` requires approved `ZUSE_ASSET_HOSTS`. |

**Isolation.** The coding container runs as UID 1000 with a read-only root filesystem, dropped capabilities, no new privileges, no host bind mounts and no Docker socket. It gets 2 CPUs, 4 GiB RAM, 256 processes and a 1 GiB workspace. Provider and GitHub credentials stay outside.

**Network access.** Docker networking stays disabled. A worker-mediated proxy permits bounded HTTPS reads to approved hosts. `ZUSE_SANDBOX_NETWORK=developer` allows the public npm registry plus `ZUSE_SANDBOX_HTTPS_HOSTS`. Use `custom` for only the listed hosts or `offline` to disable shell and installer downloads. Worker web tools and model calls have separate policies. Approved hosts can receive data in URLs, so keep secrets out of the workspace.

These controls are intended for private development. Keep the API on loopback. See [sandbox limits and lifecycle](sandbox-runtime.md) and the [engineering review](engineering-review.md) before considering public access.

## State and recovery

| State | Where it lives | What survives |
| --- | --- | --- |
| Workspace UI | React hooks, session storage and local storage | The server rebuilds the timeline. Browser preferences and opt-in text drafts persist locally. Drafts exclude images and credentials. |
| Sessions and runs | PostgreSQL | Ownership, instructions, leases, events, questions, usage, reviews, publication records, Pi history and checkpoint references. |
| Job delivery | Redis and BullMQ | Pending notifications. The dispatcher can reconstruct missing jobs from database records. |
| Source files | Private Git bundles in S3-compatible RustFS | Incremental snapshots reuse unchanged content. Each checkpoint points to a matching Pi history head. |
| Live processes | Docker container and dependency volume | A matching warm sandbox can resume shells and Chromium. A cold restore reconstructs files and history. Running processes, `node_modules` and `.next` are outside the checkpoint. |

Zuse checkpoints before explicit edits and other selected operations, when pausing for a question and at run boundaries. The worker keeps the latest 20 checkpoints per session by default, plus protected versions and required ancestors.

- **Recover from interruption** — Start Docker and run `npm start`. Inspect the last committed checkpoint and verify any unfinished commands before retrying. A crash can lose changes made after that checkpoint. Zuse never automatically reruns a partially executed command.
- **Delete a session** — The session disappears immediately. The worker retries incomplete object cleanup and releases storage quota after confirmed removal. Some database records remain soft-deleted.

See [session storage](session-storage.md), [background execution](#background-execution) and [sandbox recovery](sandbox-recovery.md) for the underlying guarantees.

### Usage and limits

The [gateway and quota ledger](../src/quotas) reserve capacity before model calls and reconcile reported usage afterward. Uncertain requests can retain a conservative charge. The default allowances are 50,000 tokens per UTC hour and 500,000 per UTC week. The provider defaults to two concurrent requests and 30 requests per minute. Parallel investigations share these limits.

Defaults allow one active run per user, four global sandboxes, 20 saved workspaces and 10 GiB of saved storage per user. Model inactivity triggers a timeout after 120 seconds by default. Active runs have no fixed overall deadline. See [quota accounting](../src/quotas) and [all configuration options](../.env.example).

## Review and publish

Local sessions support **Review** and **Export patch**. For GitHub, follow the [GitHub App setup](#github-app-setup) and [publishing permissions](#publishing-permissions). Select an authorized repository and branch to import.

1. Choose **Create PR** or ask the agent to prepare one. Open **Review PR draft** to edit the title and description.
2. Inspect the cumulative diff and recorded commands. **Review PR** checks the destination. Fork creation requires separate consent.
3. **Approve & create PR** queues the reviewed snapshot for publication. The publisher builds a commit from that exact tree, independent of local staging. Later changes require **Update PR** and fresh approval.

The [web workspace](../web/README.md) also supports grouped sessions, pinned and hidden projects, optional notifications, draft PR preferences and mobile review.

### GitHub App setup

Local workspaces work without GitHub. To sign in with GitHub and import repositories, [register a GitHub App](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/registering-a-github-app).

1. Set the homepage to `http://127.0.0.1:3001` and the callback to `http://127.0.0.1:3001/auth/github/callback`. For Vite, use port 5173 in both URLs and in `ZUSE_PUBLIC_ORIGIN`.
2. Enable expiring user access tokens. Grant read access to **Contents** for imports and **Issues** if you want to select private issues.
3. Generate a client secret and private key. Store the PEM outside the repository and install the App on the repositories you want to use.
4. Add the following settings to your local `.env` and restart the API and worker.

```dotenv
ZUSE_AUTH_MODE=github
ZUSE_PUBLIC_ORIGIN=http://127.0.0.1:3001
ZUSE_GITHUB_APP_ID=your-numeric-app-id
ZUSE_GITHUB_CLIENT_ID=your-client-id
ZUSE_GITHUB_CLIENT_SECRET=your-client-secret
ZUSE_GITHUB_PRIVATE_KEY_FILE=/absolute/path/to/private-key.pem
```

Keep the `ZUSE_TOKEN_ENCRYPTION_KEY` generated by `npm run setup:local` stable across restarts. Both processes need the same key to access saved GitHub tokens. GitHub mode uses HTTP-only cookies and disables local workspace aliases.

### Publishing permissions

Grant **Contents** and **Pull requests** read and write access on the destination repository. Changes to workflow files also require **Workflows** read and write access. Approve permission changes on existing installations. The signed-in user needs write access to the destination. Creating a fork requires separate consent and installation access on both accounts.

## Testing and evaluations

| Command | Coverage |
| --- | --- |
| `npm run typecheck` | Server and browser TypeScript |
| `npm test` | Scripted model, Pi loop, context, cancellation and unit tests. Requires Bash with Node on its PATH. |
| `npm run test:docker` | Real containers, isolation, package installation, checkpoint integrity and crash recovery. Requires the sandbox image. |
| `npm run test:api` | Integration tests with Compose services, isolated database schemas and temporary object storage |
| `npm run test:ui` | Playwright browser tests with deterministic API fixtures. Install Chromium with `npx playwright install chromium` first. |
| `npm run test:eval` | Evaluation bridge and harness tests |
| `npm run eval` | Run the 90-task suite with real model requests and configured Langfuse logging |
| `npm run eval:smoke` | Harbor smoke pipeline using `uv` |

See [local test notes](local-testing.md) for Windows and cold-preview checks. [Zuse Eval](../evals/README.md) documents the curated tasks, isolated run folders and reports for comparing task success, token usage, model calls and elapsed time.

## Explore the code

| Start here | Follow the implementation |
| --- | --- |
| Browser and API | [React workspace](../web/src) · [Fastify routes](../src/api/app.ts) · [Event stream](../src/api/stream.ts) |
| Agent and tools | [Pi integration](../src/agent.ts) · [Context](../src/context) · [Tool adapters](../src/tools) · [Web access](../src/web) · [Questions](../src/interactions) |
| Execution | [Background jobs](../src/jobs) · [Docker controller](../src/sandbox) · [Container executors](../docker/sandbox) |
| Persistence | [Session history](../src/sessions) · [Database](../src/db) · [Migrations](../migrations) · [Object storage](../src/storage) |
| Delivery | [GitHub](../src/github) · [Review artifacts](../src/review) · [Publishing worker](../src/publishing) |

The repository also includes [private VM packaging notes](../deploy/README.md) for a future deployment. The local setup above requires no VM or public endpoint.
