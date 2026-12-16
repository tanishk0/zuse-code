# Sandbox recovery and model changes

The session UUID identifies persistent work, not a particular Docker container.
PostgreSQL stores incremental Pi history and the last committed checkpoint.
Object storage holds workspace bundles and legacy transcripts. Restore requires
both stores. See [checkpoint retention](../README.md#run).
Never delete the PostgreSQL/object-storage volumes to fix startup.

## Starting and returning

After first-time setup (`npm run setup:local` and `npm run build`), run `npm start`
from the repository with Docker Desktop running. This foreground supervisor brings
up the existing Compose volumes, ensures the execution image and checkpoint bucket,
applies migrations and runs API/worker children. Failed startup and exited children
are retried. Ctrl+C stops the app; its infrastructure and saved sessions remain.
After rebooting the computer, run `npm start` again. OS-level automatic startup is
not installed by this command.

Redis, PostgreSQL and object storage use `restart: unless-stopped`. Named volumes
retain their data when containers are recreated. `/readyz` in the real API checks
database, bucket, a recent worker heartbeat and the installed Docker image.

Open the same saved session and send the next instruction. The worker reconstructs
its files and Pi context from the checkpoint. Commands from an
interrupted run are never replayed automatically. Changes after the last successful
checkpoint can be lost in a crash; the UI retains the interrupted run separately.

## When a preview fails

The worker checkpoints the workspace before every `browser_open`. A browser
timeout closes the preview and leaves independently managed shells running
when Docker confirms cleanup. If cleanup fails, the worker discards the unsafe
container. Once per run, it can restore the checkpoint taken immediately before
a preview, write, edit or dependency install and continue in the same session.
The failed tool still reports an error. The worker never repeats the command.
Live shell IDs and browser state expire, and dependencies may need reinstalling.

If recovery fails, cleanup fails again, or the worker had no checkpoint from
immediately before the tool, send the next instruction in the same session. The worker
restores the last committed files and conversation once Docker is available.

## Interrupted imports and tool calls

A repository import interrupted before its first checkpoint is retried in the same
session under its advisory lock. GitHub imports use the original pinned revision
and freshly authorized credentials. Local imports require their trusted workspace
alias still to exist. The worker releases abandoned initial-import capacity after
two minutes only when no importer holds that lock.

Restoration also adds a checkpoint boundary to the model's context: completed
actions already exist in the restored files, and an interrupted action must be
checked before retrying. Tool calls that repeatedly fail with identical arguments
and error results stop after three consecutive attempts and preserve a recoverable failed
run instead of silently consuming more requests. The stop reason is saved into the
model's conversation as well, so a follow-up sees the blocker. Successful tool calls,
including repeated reads of the same file, do not trigger this guard and break the
consecutive-failure sequence.

## Dependencies after a restore

Docker network access stays disabled. The [workspace network policy](../README.md#workspace-network-policy)
permits public npm package reads through the worker by default. The managed
`installDependencies` tool installs directly into the workspace volume with
scripts disabled and closes its proxy before running `npm rebuild` offline. Python,
Make and a C++ compiler support local native rebuilds; scripts needing additional
network downloads can still fail and must be reported accurately. Builds using
`next/font/google`, browser downloads or similar external assets need local/vendored
assets; npm installation does not grant the build process internet access.

The default uses `npm ci` with an existing lockfile. After changing package.json,
use `installDependencies({updateLockfile:true})` to resolve/update the existing
lockfile. Projects requiring legacy peer handling can pass `legacyPeerDeps:true`.
Only public npm registry dependencies are accepted. Private registries, URL/Git/file
dependencies and npm workspaces are unsupported by the managed installer.

Dependencies and `.next` caches use disposable volumes rather than source
checkpoint space. They are excluded from saves/restores, including old checkpoints
containing partial installs. Source files, package-lock.json and conversation
remain durable. After restore, check the [session cache](../README.md#worker-sandbox-lifecycle) before using `installDependencies`.
`npm start` builds the configured sandbox image if absent.
Coding containers have 2 CPUs, 4 GiB RAM and a 1 GiB source tmpfs.
Managed installs allow ten minutes for npm and five minutes for the offline
rebuild. Matching inputs and a healthy installation skip both steps, even
after a model timeout. Use `installDependencies({force:true})` for a damaged
installation. A cache hit leaves running shells and previews alone.

Unless the proxy allows registry.npmjs.org, direct npm requests use offline mode.
Blocked downloads cannot
be fixed by deleting lockfiles or repeating direct registry installs.
Three uncached-install failures also stop the run even when the model changes
install flags or inspects files between attempts; those retries cannot change the
missing registry access.

## Changing provider settings

Edit these values together in `.env`:

```dotenv
ZUSE_API_KEY=your-current-key
ZUSE_BASE_URL=https://your-openai-compatible-endpoint/v1
ZUSE_MODEL=your-tool-capable-model
ZUSE_CONTEXT_WINDOW=32768
ZUSE_MAX_OUTPUT_TOKENS=4096
```

API model discovery/submission and worker execution read current
settings between runs. A claimed run holds one snapshot for its agent and gateway;
an edit cannot swap its credentials midway through a tool loop. Keys are never
stored in session metadata or passed to the coding container. Invalid or blank
configuration fails a run without replacing the saved checkpoint. Fix it and send
another instruction in the same session.

Explicit process environment values override `.env`. Environment-only deployments
must restart with the updated environment. Infrastructure, GitHub authentication,
queue and storage settings also still require an app restart. Do not rotate the
GitHub token encryption key as part of changing the model key.

The provider adapter supports tool-capable OpenAI Chat Completions-compatible
models. Context/output limits must match the selected model. Pi manages normal
conversation compaction; switching to a much smaller window can still exceed its
input budget during compaction. The saved history remains intact: use a sufficiently
large context window/model to continue. A provider authentication error or a new
GitHub sign-in requirement does not delete sandbox files. Browser GitHub login
expires after seven days and can be renewed by signing in again.

## Token accounting

Each upstream call reserves the configured full context window. A successful call
with positive usage replaces the reservation with Pi's normalized provider-reported
`usage.totalTokens`. The provider's structured metadata is authoritative for this
accounting; the assistant's prose is not. Missing usage, interrupted requests and
uncertain errors retain a conservative charge. Unsent requests charge zero.

Expired reservations settle conservatively before admission reads usage, so calls
abandoned days ago cannot remain outstanding forever across UTC quota resets.
Their ledger charges remain recorded. Hourly/weekly allowances currently aggregate
all models; individual ledger entries record the requested model. Model-specific
prices and monetary billing are not configured. Ensure allowances can accommodate
at least one complete context-window reservation for the current model.

Verification uses scripted local model endpoints, isolated database schemas and
temporary buckets. Tests cover restart/crash recovery, live model/key/endpoint
changes, old timestamps and reservations, invalid configuration, import locking,
lost idle compute, checkpoint integrity and retained conversation/tool history.
