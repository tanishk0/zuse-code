<!-- Explains how to run, understand and verify the implemented Zuse Code phases. -->
# Zuse Code

A TypeScript cloud coding agent built incrementally with Pi SDK **1.8.0**.
Phases 1–10 are implemented: a minimal React browser workspace, terminal conversations, model streaming, isolated
Docker tools, saved-session recovery, a PostgreSQL/S3-backed API, Redis/BullMQ workers,
and a trusted model gateway with durable quotas. GitHub App OAuth and repository
sessions are available after [App registration and configuration](docs/phase-7.md).
Worker agents also have [web search/fetch and durable user questions](docs/phase-8.md).
[Saved reviews, patch export and approved publishing](docs/phase-9.md) are available
through the API and [browser UI](docs/phase-10.md); publishing requires additional GitHub App write permissions.
Pi owns the agent loop and context management.

For repeatable agent tests, see [Zuse Eval v1](evals/README.md): a curated Harbor suite with separate run folders, metrics and comparison reports.

## Run

Requires Node.js 22.19+ and a running Docker engine configured for Linux containers.
Bash on the host is only required for the optional local backend.

```powershell
npm ci --ignore-scripts
npm run infra:up
npm run setup:local
npm run sandbox:build
npm run build
npm run api
# In a separate terminal:
npm run worker
```

Open **http://127.0.0.1:3001** for the built UI. Development mode asks for the
local `ZUSE_API_TOKEN` from your ignored `.env`; the credential is kept in this
browser tab's session storage. GitHub mode uses HTTP-only login cookies instead.
For frontend hot reload, run `npm run ui` and open **http://127.0.0.1:5173**.
GitHub development must set `ZUSE_PUBLIC_ORIGIN` and the registered OAuth callback
to that same frontend origin. See [Phase 10](docs/phase-10.md) for setup and tests.

`setup:local` preserves existing settings and generates missing development
infrastructure settings and a private API token. Set `ZUSE_API_KEY` and
`ZUSE_MODEL` to a tool-capable model available on your account. Configure its
supported context/output limits. The default endpoint is NVIDIA's OpenAI-compatible
API; the model ID is configurable. Never commit a real key.

Local Redis uses `redis://127.0.0.1:16379`. Older `.env` files using port `63799`
must update `REDIS_URL` to match; that high port can fall in Windows' reserved
port ranges after a Docker restart. Restart the worker after changing `.env`.

```powershell
npm run dev -- --help
npm run dev
npm run dev -- --list
npm run dev -- --session <session-UUID>
npm run dev -- --workspace examples/fixture --prompt "Read sum.mjs and its test. Fix any addition bug without editing tests. Run node --test sum.test.mjs and report the actual result."
```

**Docker is the default backend.** The input directory is copied into `/workspace`
in a new container. Host files remain unchanged. Each Docker chat gets a printed
session UUID. `/exit`, a one-shot command ending, or 15 minutes of idle time saves
the workspace and removes compute. Reopen with `--session <UUID>`; the next
instruction restores files into a fresh container with Pi's prior context.
`/history` shows saved messages/tool results without thinking blocks; `/sleep`
immediately saves and removes compute. Ctrl+C stops an active run and leaves an
interactive chat available; at the prompt it exits. SIGTERM stops execution and
exits. A failed one-shot run returns a nonzero code.

**PostgreSQL and S3 are the default storage backend.** PostgreSQL stores users,
sessions, runs, events and checkpoint references; S3 stores workspace archives and
native Pi history. Local Compose runs PostgreSQL and RustFS with persistent Docker
volumes. The runtime's local archive directories are disposable caches.
The last committed checkpoint pair is authoritative; commands are never replayed
automatically. See [Phase 4 setup and API](docs/phase-4.md).

Old filesystem sessions remain untouched. To use the Phase 3 adapter explicitly:

```powershell
npm run dev -- --storage local --list
npm run dev -- --storage local --session <old-session-UUID>
```

The Phase 1 backend remains available explicitly for trusted local development:

```powershell
npm run dev -- --backend local --workspace examples/fixture
```

Local mode executes commands with the host's permissions and environment. The
workspace path is not a local security boundary. Docker mode never falls back to
host execution if container provisioning or a remote tool fails.

## Execution flow

```text
CLI → Pi AgentSession (host) → model endpoint (host)
          ↓ tool call
      Docker adapter → docker exec → Pi tool implementation (container)
          ↑                              ↓
      Zuse events ← tool result / partial output

HTTP API → PostgreSQL run + outbox → Redis/BullMQ → separate Pi/Docker worker
                                                       ↓
                                              model gateway → provider
        ↘ PostgreSQL (metadata/events/leases) + S3 (workspace/Pi history)
```

The container entrypoint executes tools only: no model connection, agent loop or
credentials. Both sides pin Pi 1.8.0; the base image is pinned by digest and the
image's npm dependencies use their own lockfile. Node 22 runs the small TypeScript
executor directly using built-in type stripping.

- `src/agent.ts`: model/session configuration, remote-tool allowlist and explicit cancellation without active-run deadlines.
- `src/events.ts`: stable assistant/tool events, bounded display text, best-effort key redaction; no thinking blocks.
- `src/cli.ts`: terminal chat, backend selection, interrupts and lifecycle cleanup.
- `src/sandbox/docker.ts`: workspace import, container lifecycle and remote Pi tool definitions.
- `src/sandbox/process.ts`: Docker CLI transport using argument arrays, output bounds and timeouts; no host shell interpolation.
- `src/sandbox/archive.ts`: bounded binary archive transfer; archives are never extracted on the host.
- `src/sessions/store.ts`: local metadata, immutable checkpoint pairs, checksums and exclusive locking.
- `src/sessions/session.ts`: durable history, checkpoint boundaries, idle shutdown and recovery.
- `src/sessions/postgres-store.ts`: database advisory locks, transactional checkpoint references and S3-backed history.
- `src/db/`: PostgreSQL connections, migration execution and owner-scoped queries.
- `migrations/`: checksummed SQL schema migrations.
- `src/storage/s3.ts`: bounded S3 uploads/downloads and object cleanup.
- `src/api/`: Fastify routes, development authentication and durable run submission.
- `src/jobs/`: durable outbox publication, BullMQ delivery, worker leases, fencing and crash reconciliation.
- `src/quotas/`: trusted streaming gateway, PostgreSQL token/storage budgets, informational compute telemetry and legacy object inventory.
- `src/github/`: OAuth, encrypted GitHub credentials, repository authorization and disposable Git import.
- `src/web/`, `src/tools/`, `src/interactions/`: trusted web access, Pi tool adapters and durable questions/answers.
- `src/review/`, `src/publishing/`: immutable Git reviews, binary patches, explicit approvals and durable GitHub publication.
- `compose.yaml`: local PostgreSQL, S3-compatible RustFS and Redis services with persistent volumes.
- `docker/sandbox/executor.ts`: executes Pi's read/write/edit/bash/grep/find/ls implementations in Linux.
- `docker/sandbox/cleanup.ts`: terminates tool processes, including detached children, while preserving the container's idle PID 1.

All remote tools execute sequentially per sandbox. After every tool, remaining
background processes are killed. Cancellation and tool timeouts perform the same
cleanup before another tool can start. If process cleanup cannot be confirmed,
the sandbox is disabled and container termination is attempted. Background servers
and long-running watchers spanning tool calls are intentionally unsupported here.

The adapter exposes partial tool output; the CLI prints finalized tool output to
avoid repeating cumulative chunks. Tool failures go back to Pi for correction.
A completed run means execution ended; it does not guarantee a solved task.

## Phase 2 limits

| Resource | Limit |
|---|---|
| CPU | 1 CPU |
| RAM / RAM+swap | 512 MiB / 512 MiB |
| Processes | 128 |
| Writable workspace | 256 MiB tmpfs, owned by UID 1000; permits executable build/test scripts |
| Temporary files | 64 MiB tmpfs |
| Tool duration | No default deadline; explicit tool-call timeouts and Stop are supported |
| Run duration | No active-run deadline or hourly/daily compute-time quota |
| Tool transport output | 2 MiB per call |
| Imported workspace | 2 MiB/file, 32 MiB total, 5,000 files |

Tmpfs usage counts toward container memory. The root filesystem is read-only;
tools run as UID 1000 with all capabilities dropped and no new privileges. No host
bind mounts, Docker socket, ports or credentials are passed to the container.
Workspace import excludes `.git`, `node_modules`, `.zuse`, `.ssh`, `.aws`, `.codex`,
`.agents` and `.env*`; symlinks and nonregular entries are rejected. This is not a
general secret scanner: choose an input directory containing only intended files.

Networking is disabled in this phase. Node, Bash, Git, ripgrep and fd are preinstalled;
external dependency installation requires a later controlled-network design. These
restrictions are developmental defaults, not a claim of public multi-tenant safety.
Docker hardening and the spec's public-release isolation gate still apply.

No project/global extensions, skills, prompt templates or configuration are
auto-loaded. Docker conversations are persisted; explicit local mode is still ephemeral. Model prices are not configured;
zero placeholder prices do not represent billed costs.

## Verify

JSON files cannot contain comments, so their purposes are documented here:

| File | Purpose |
|---|---|
| `package.json` | Declares the application's dependencies and development commands. |
| `package-lock.json` | Locks the application's exact dependency tree for reproducible installs. |
| `tsconfig.json` | Configures strict TypeScript checking and compiled output. |
| `docker/sandbox/package.json` | Declares the Pi dependency installed in the tool-execution image. |
| `docker/sandbox/package-lock.json` | Locks the sandbox image's exact npm dependency tree. |

```powershell
npm run build
npm test
npm run test:docker
npm run test:api
```

`npm test` runs Phase 1 regression tests using a local scripted model endpoint and
real Pi tools. `npm run test:docker` requires the built image and running Docker;
it runs real containers and fails if Docker is unavailable. It checks all seven
tools, parallel independent workspaces, host-file preservation, resource settings,
disk exhaustion, credential boundaries, cancellation, deadlines, detached-child
cleanup, container removal and the host Pi loop calling remote tools. It also tests
archive fidelity, saved context across app restarts, real idle shutdown, checkpoint
integrity, and recovery from an app killed during a shell command. Test files run
serially to avoid competing with each other's intentionally short deadlines.
`test:api` additionally requires the Compose services. It uses an isolated database
schema and temporary object bucket to verify migrations, ownership, validation,
concurrency, cancellation, S3-backed restoration, and failed uploads.

A live smoke test also passed with the configured NVIDIA model
`nvidia/nemotron-3-ultra-550b-a55b`: it wrote a file in Docker, ran the fixture test
(1 pass, 0 failures) and read the generated file. The source workspace was unchanged.
Model availability and behavior can vary; this is an observation, not a hard-coded default.

The API defaults to `127.0.0.1:3001` with a development bearer token from `.env`.
Development mode accepts trusted workspace aliases. GitHub mode uses browser
sessions and authorized repository selection; see [Phase 7 setup](docs/phase-7.md). **Agent
runs now execute in a separate BullMQ worker** and survive API shutdown. See
[Phase 5 operation and guarantees](docs/phase-5.md) and [Phase 6 quotas](docs/phase-6.md).
The API/worker path enforces quotas; the direct CLI remains unmetered trusted development tooling.
The browser consumes persisted SSE activity with reconnect/replay. The project
still requires the isolation and deployment work described in the spec before public access.

Current dependency check reports four existing findings: two moderate entries through
`standardwebhooks` / `@stablelib/ed25519` and two low entries through Pi's pinned
`minimatch`. Pi remains at 1.8.0; review these dependencies before deployment.
