<!-- Explains how to run, understand and verify the implemented Zuse Code phases. -->
# Zuse Code

A TypeScript cloud coding agent built incrementally with Pi SDK **1.8.0**.
Zuse includes a React browser workspace, model streaming, isolated
Docker tools, saved-session recovery, a PostgreSQL/S3-backed API, Redis/BullMQ workers,
and a trusted model gateway with durable quotas. GitHub App OAuth and repository
sessions are available after [App registration and configuration](docs/phase-7.md).
Worker agents also have [web search/fetch and durable user questions](docs/phase-8.md).
[Saved reviews, patch export and approved publishing](docs/phase-9.md) are available
through the API and [browser UI](docs/phase-10.md); publishing requires additional GitHub App write permissions.
Pi owns the agent loop and context management.

For repeatable agent tests, see [Zuse Eval v1](evals/README.md): a curated Harbor suite with separate run folders, metrics and comparison reports.

## Run

Requires Node.js 22.19+, Git on the API and worker hosts, and a running Docker engine configured for Linux containers.
Bash on the host is only required for the optional local backend.

```powershell
npm ci --ignore-scripts
npm run infra:up
npm run setup:local
npm run sandbox:build
npm run build
npm start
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

`npm start` brings up the existing infrastructure volumes, applies migrations, ensures
the checkpoint bucket and sandbox image exist, and supervises the API and worker.
It retries startup while Docker/storage are unavailable and restarts exited app
processes. Keep this command running; after a computer restart, start Docker Desktop
and run `npm start` again. It does not install an operating-system startup service.
`npm run api` and `npm run worker` remain available for separate terminals.

Local Redis uses `redis://127.0.0.1:16379`. Older `.env` files using port `63799`
must update `REDIS_URL` to match; that high port can fall in Windows' reserved
port ranges after a Docker restart. Infrastructure/auth changes require restarting
the app. Model settings and provider keys in `.env` reload between runs.

Existing sessions now use the current deployment model, endpoint, context/output
limits and API key on their next instruction. Change those values together in
`.env`; files and conversation stay with the same session UUID. Running work keeps
its original configuration until it finishes. Explicit environment overrides take
precedence; restart environment-only deployments after changing those variables.
See [sandbox recovery and token accounting](docs/sandbox-recovery.md).

The worker runs file and shell tools in Docker under `/workspace`. Each instruction restores the saved conversation and either resumes a matching warm workspace or restores files from a checkpoint. See [worker sandbox lifecycle](#worker-sandbox-lifecycle).

For independent questions the parent can call `delegate` with up to
`ZUSE_MAX_SUBAGENTS` tasks across the run (default 5). Each investigator starts
with its own question and can only read, search and list workspace files.
Investigators can run model calls and read-only Docker tools concurrently. Only the parent edits files
and saves checkpoints. The parent receives summaries, including any failures.

Investigators use the same model, key and usage ledger. Each has a 15-tool-call
limit and at most 1,000 output tokens per request. To run five at once, set
`ZUSE_PROVIDER_CONCURRENCY` to at least 5 and allow room for five concurrent
reservations of up to 32,768 tokens each. Lower limits reduce parallelism.
The provider can still throttle requests. Restart the worker after changing limits.

PostgreSQL stores users, sessions, runs, events, native Pi entries and checkpoint
references. S3 stores private Git bundles. Local Compose runs PostgreSQL and RustFS with persistent Docker
volumes. The runtime's local archive directories are disposable caches.
The last committed checkpoint pair is authoritative; commands are never replayed
automatically. See [Phase 4 setup and API](docs/phase-4.md).

Use **History → Restore** in an idle session to restore files and agent context
together. The timeline, later checkpoints and published GitHub changes remain
available. New work continues from the selected version.

Migrations run with `npm start`. For separately managed services, apply
`npm run db:migrate` before starting the API and worker. Migrations through 011 keep older
TAR, single-blob bundle and S3 history checkpoints readable.

Each checkpoint pairs a workspace version with a conversation head. Pi entries
are appended by their native IDs, with a separate rolling checksum for recovery. Restoring an older head and continuing creates a separate branch
that shares the earlier entries. Messages are saved as they finish. The worker
checkpoints before explicit writes, edits, dependency installs, previews and asset downloads,
and when a run completes, pauses for a question, fails, hits a limit or is cancelled.
Unchanged files reuse the existing Git snapshot. Shell commands and live previews
can modify files between checkpoints. A crash can lose those uncommitted changes.
Warm resumes verify conversation history and reuse the matching container.
Cold resumes reconstruct and verify the workspace archive.

Docker transfers files as temporary, sorted GNU TAR archives with normalized
modification times. The worker streams regular files into a bare Git tree and
stores the archive layout separately in that tree to preserve permissions, symlinks
and empty directories. It never checks out project paths on the host.

**Retention (migration 009).** The worker keeps the latest 20 checkpoints per
session by default. Set `ZUSE_RETAINED_CHECKPOINTS` before starting the worker
to change this, including for existing sessions. These are checkpoints, not
messages. Older restore points can expire. The original import, current version,
versions referenced by reviews or questions, and required Git ancestors stay
available. At ten bundles, Zuse shortens the chain to the earliest ancestor
that still supplies all reused file blobs. Chains can stay longer when needed.

The worker checks idle sessions for unreferenced uploads and abandoned quota
reservations. It waits at least an hour from ledger registration before removing
these objects. Deleting a session hides it immediately and attempts full object
cleanup without that delay. The worker retries incomplete deletions. Quota is
released only after storage confirms removal. Database records such as run
instructions and events remain soft-deleted.

Legacy filesystem sessions remain on disk. The app no longer reads them.

## Execution flow

```text
HTTP API → PostgreSQL run + outbox → Redis/BullMQ → separate Pi/Docker worker
                                                       ↓
                                              model gateway → provider
        ↘ PostgreSQL (metadata/events/leases/Pi history) + S3 (workspace bundles)
```

The container entrypoint executes tools only: no model connection, agent loop or
credentials. Both sides pin Pi 1.8.0; the base image is pinned by digest and the
image's npm dependencies use their own lockfile. Node 22 runs the small TypeScript
executor directly using built-in type stripping.

- `src/agent.ts`: model/session configuration, remote-tool allowlist and explicit cancellation without active-run deadlines.
- `src/events.ts`: stable assistant/tool events, bounded display text, best-effort key redaction; no thinking blocks.
- `src/sandbox/docker.ts`: workspace import, container lifecycle and remote Pi tool definitions.
- `src/sandbox/process.ts`: Docker CLI transport using argument arrays, output bounds and timeouts; no host shell interpolation.
- `src/sandbox/archive.ts`: bounded binary archive transfer; archives are never extracted on the host.
- `src/sessions/store.ts`: checkpoint types, persistence contract and checksums.
- `src/sessions/session.ts`: durable history, checkpoint boundaries and recovery.
- `src/sessions/postgres-store.ts` manages database advisory locks and publishes checkpoint references transactionally.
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
- `docker/sandbox/executor.ts`: executes Pi file tools and the internal npm rebuild step in Linux.
- `docker/sandbox/cleanup.ts`: terminates tool processes, including detached children, while preserving the container's idle PID 1.

### Pull requests in chat

In a GitHub session, choose **Create PR** or ask Zuse to prepare a PR.
The agent can suggest a title and description. Open **Review PR draft** to
edit them. Expand the file summary to inspect the cumulative diff and recorded
commands. **Review PR** checks the destination without publishing. Only
**Approve & create PR** queues the reviewed snapshot for GitHub. Creating a
fork needs separate consent. Later changes use **Update PR** and a new approval.

The publisher builds a commit from the approved file tree. Local staging and
commits do not select which changes ship. Publishing leaves the sandbox checkout
and shell in place. The **Open PR** link shows the remote result. Development
workspaces support **Review** and **Export patch**.

### Shell sessions

`exec_command` reuses Bash by default. It starts in `/workspace` and retains
the working directory, variables, exports, functions, options and previous
exit status between commands. For example, after `cd web && export PORT=5174`,
the next command runs in `/workspace/web` with that port. File tools still
resolve relative paths from `/workspace`.

A finished command returns its exit code. A running command returns a session
ID and keeps running. A new command while Bash is busy uses another available
shell. Once the original command finishes and you collect its exit code,
the original shell has priority again. The default wait is 10 seconds and
the maximum wait per call is 60 seconds.

Use `isolated: true` for a one-off command at the workspace root, for example
`exec_command({ cmd: "npm run dev", isolated: true, yield_time_ms: 1000 })`.
Use `tty: true` for a separate terminal program. Both leave the default
shell available for other work.

Use `write_stdin({ session_id: 123, chars: "" })` to poll for new output
or pass input such as `"yes\n"`. The default wait is one second. Send
`"\u0003"` alone to terminate that session or `"\u0004"` for EOF.
Each response keeps the last 16,000 characters of new output. Poll to
collect the final exit code and release the slot. Up to three sessions
can remain open. Use a foreground command without `&` to keep a server
running. Cancelling a shell tool or hitting its deadline closes only the
affected terminal. Other terminals and the preview stay available while
the run continues. Reinstalling dependencies stops shell sessions and the preview.

Shell state lives in the Bash process. Exiting or replacing Bash, stopping
the session, sending pipe EOF, or changing the proxy configuration can end it.
A cold restore recovers checkpointed files and conversation and starts the
next shell at the workspace root. Verify unfinished commands before retrying.

### Worker sandbox lifecycle

Successful runs, clarification pauses and model timeouts with a healthy checkpoint freeze managed
processes and suspend proxy access between instructions. A follow-up
on the same worker can resume them when the checkpoint still matches.
Maintenance runs about every 30 seconds and keeps at most two idle containers
warm per execution host after each sweep. After 10 idle minutes the worker
stops the container. The next instruction restores source from its checkpoint.
After 24 hours the container is removed. The session's Docker dependency volume
expires after seven idle days. A checkpoint mismatch, failure, cancellation or
change to root npm inputs without a successful reinstall invalidates reuse.
Shutdown stops idle containers. A different worker can restore files but
cannot inherit running processes. Idle cleanup requires a running worker.
Docker volume usage is separate from the object storage quota.

The worker checks its PostgreSQL execution lease every 500 ms. Temporary
database failures can recover within the last confirmed lease (30 seconds by
default). A rejected renewal, lost session lock or expired lease stops work.
Look for the run ID in worker logs for the renewal error and recovery status.
Each Docker host needs a distinct, stable `ZUSE_EXECUTION_HOST`. A replacement
worker on that host must be able to reach the same Docker daemon to clean up
interrupted sessions. File checkpoints travel across workers. Live shell and
browser processes stay local to the worker that started them.

For optional binary downloads set `ZUSE_ASSET_HOSTS` on the worker to
comma-separated exact hostnames. The metered `downloadAsset` tool accepts
public HTTPS on those hosts, checks each redirect and creates a new file
in the workspace root.

### Workspace network policy

Set `ZUSE_SANDBOX_NETWORK` on the worker and restart it to change policy.
The default `developer` mode permits package metadata and tarball downloads
from `registry.npmjs.org`. Set `ZUSE_SANDBOX_HTTPS_HOSTS` to add exact
comma-separated hostnames. Use `custom` for just those hostnames or `offline`
to disable both shell and managed installer downloads. The Docker network
remains disabled in all modes. For example, add `pypi.org,files.pythonhosted.org` and run
`python3 -m venv /tmp/venv && /tmp/venv/bin/pip install six`.
See `.env.example` for other registry hosts. Prefer `installDependencies` for npm.

Shell sessions share a loopback HTTPS proxy and temporary certificate. It terminates
TLS locally for approved hosts on port 443. The worker fetches the URL over
verified HTTPS during the active run, even between polls. Only GET and HEAD are supported
(HEAD uses a GET with the body discarded). The worker checks each redirect and
DNS result and forwards no client headers or body. Authenticated registries,
uploads and tools that ignore proxy settings are unsupported.
The per-run budget covers both shell requests and managed installs. Defaults are
5,000 requests (`ZUSE_PACKAGE_RUN_REQUESTS`), 250 MiB per response
(`ZUSE_PACKAGE_MAX_MIB`) and 2 GiB total (`ZUSE_PACKAGE_RUN_MIB`).
Responses stream in chunks. Failed attempts and delivered bytes count.
These limits cover every approved proxy host, including documentation sites.
Worker web search, fetch and asset tools share a separate 30 requests per run
and 2 MiB per response by default. Only approve trusted hosts. Any code
in the sandbox can send data in URL paths or queries to those hosts.
The managed installer restricts its downloads to npm even if shells can reach
additional hosts. Worker web tools have a separate policy. Treat dependency
names and paths as externally visible. Avoid placing secrets in the workspace.

### Browser previews

`browser_open` opens a local URL in headless Chromium inside the coding sandbox.
If a shell is already serving the app, omit the command to connect to it.
If the connection is refused, the commandless preview starts a static server on
that port. For static files, use `http://127.0.0.1:8080/` and omit the command.
For Vite, use `npm run dev -- --host 127.0.0.1 --port 5173` with the matching URL.
Only local HTTP previews are supported. No host port is published.

For plain root `npm run dev`, `npm run preview`, `npm run start` and `npm start`,
the worker checks whether the script starts with a declared package executable
such as `next` or `vite`. If that executable is missing, the managed installer
runs before Chromium starts, using `npm ci` when a lockfile exists. Active
shell sessions block this automatic install so they are never silently closed.
Use `installDependencies` explicitly for custom shell commands, stale packages
or lockfile changes. Static previews skip provisioning.

Use `browser_snapshot` to get element references, then `browser_interact` to click,
fill, press keys or scroll. `browser_console` reports recent messages and page errors.
`browser_screenshot` sends a 1024 × 720 JPEG to the vision model on the next turn.
Saved transcripts keep the text summary only. Checkpoints pause and resume the
preview. File edits and ordinary commands preserve the page. Hot reload depends on the development server.
Harbor evals share the six file tools and the production `exec_command` and
`write_stdin` shell sessions. Harbor supplies the task image and network policy.

The adapter exposes partial tool output. Tool failures go back to Pi for correction.
A completed run means execution ended; it does not guarantee a solved task.

## Sandbox limits

| Resource | Limit |
|---|---|
| CPU | 2 CPUs for coding and npm, 1 for import/review |
| RAM / RAM+swap | 4 GiB for coding and npm, 2 GiB per import or review container. Swap disabled |
| Processes | 256 |
| Writable workspace | 1 GiB coding and GitHub import, 1.5 GiB review |
| Dependencies / Next build cache | Session dependency volume and container-local Next cache |
| Temporary files | 1 GiB for coding and npm, 128 MiB for import/review |
| Tool duration | Browser calls default to 35 seconds. Shell calls yield after a bounded wait and support Stop. |
| Run duration | No active-run deadline or hourly/daily compute-time quota |
| Tool transport output | 2 MiB per call |
| Imported source and review input | 16 MiB/file, 512 MiB total, 50,000 entries including directories |
| Checkpoints | 1,152 MiB TAR, 1,280 MiB stored object, 10 GiB saved storage per user by default |
| Review output | 16 MiB of new blobs, 64 MiB total artifact |

Tmpfs usage counts toward container memory. The root filesystem is read-only;
tools run as UID 1000 with all capabilities dropped and no new privileges. No host
bind mounts, Docker socket, ports or credentials are passed to the container.
Workspace import excludes `.git`, `node_modules`, `.next`, `.zuse`, `.ssh`, `.aws`, `.codex`,
`.agents` and `.env*`; symlinks and nonregular entries are rejected. This is not a
general secret scanner: choose an input directory containing only intended files.

The agent's `installDependencies` tool installs public npm dependencies directly
in the session's `/workspace/node_modules` volume. It validates the root manifest
and lockfile, downloads packages with scripts disabled, closes the registry proxy
and runs lifecycle rebuilds offline. Matching npm inputs and installed packages
skip both installation and rebuild. Use `force: true` to repair a damaged tree.
Plain shell commands such as `npm install is-number` use the active proxy and
can run package scripts with access to approved hosts. Prefer the managed tool
for existing projects. Existing
lockfiles use `npm ci`; `updateLockfile: true` uses `npm install` while retaining
existing version pins where possible. `legacyPeerDeps: true` is available when a
project requires it. This currently supports a single root npm project; private
registries, arbitrary URL/Git/file dependencies and npm workspaces are rejected.

The image includes Node.js, Python 3, C/C++ (GCC), OpenJDK 21, Go, Rust with
Cargo, the .NET 10 SDK, Bash, Git, ripgrep, fd and Make.
`node_modules` and `.next` are excluded from checkpoint saves/restores; source,
lockfiles and conversation remain durable. After a restore, check for cached dependencies before provisioning from the saved lockfile.
Offline mode blocks uncached registry requests. Repeated
identical tool failures stop with an explicit recoverable error after three attempts;
successful repeated reads and checks are allowed.
These remain local development boundaries, not a claim of public multi-tenant safety.
Docker hardening and the spec's public-release isolation gate still apply.

No project/global extensions, skills, prompt templates or configuration are
auto-loaded. Docker conversations are persisted. Model prices are not configured;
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

To exercise a full cold Next.js preview, set `ZUSE_TEST_NEXT=1` when running
`node --import tsx --test --test-name-pattern="cold Next" test/integration/jobs.test.ts`.
This optional test uses local Compose services and downloads dependencies from
the public registry. It interrupts one heartbeat in a private test schema and
verifies that the worker recovers, renders the page and resumes the browser on
the next instruction.

`npm test` includes a local scripted model endpoint and real Pi tools. Use
Node.js 22.19+ and a working Bash with Node on its PATH. On Windows, verify
Git Bash from the same PowerShell environment that runs the tests.

```powershell
& "$env:ProgramFiles\Git\bin\bash.exe" -c 'printf "Bash ready\n" && node --version'
```

If Git Bash reports an MSYS access error before printing the marker, run the
suite in an environment where Git Bash can start. To test the repetition
rules independently of shell startup, run
`node --import tsx --test test/repetition.test.ts`. The full suite also checks
that cancellation stops a real child process.

`npm run test:docker` requires the built image and running Docker;
it runs real containers and fails if Docker is unavailable. It checks all seven
file/shell tools plus the trusted npm installer, parallel independent workspaces, host-file preservation, resource settings,
disk exhaustion, credential boundaries, cancellation, deadlines, detached-child
cleanup, container removal and the host Pi loop calling remote tools. It also tests
archive fidelity, saved context across app restarts, sandbox cleanup, checkpoint
integrity, real public package installation, offline lifecycle/build/test execution,
lockfile updates, and recovery from an app killed during a shell command. Test files run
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
The API/worker path enforces quotas.
The browser consumes persisted SSE activity with reconnect/replay. The project
still requires the isolation and deployment work described in the spec before public access.

Current dependency check reports four existing findings: two moderate entries through
`standardwebhooks` / `@stablelib/ed25519` and two low entries through Pi's pinned
`minimatch`. Pi remains at 1.8.0; review these dependencies before deployment.
