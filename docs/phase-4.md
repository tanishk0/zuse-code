<!-- Documents the PostgreSQL/S3 architecture, API workflow, infrastructure setup and explicit Phase 4 boundaries. -->
# Phase 4: API and deployable persistence

The storage/API design below remains in use. Phase 5 supersedes its in-process
execution section with a separate Redis/BullMQ worker; see [current worker setup](phase-5.md).

PostgreSQL now owns session/run metadata, checkpoint references and activity events.
S3-compatible object storage owns workspace archives and native Pi history. Docker
containers and local archive caches can disappear without becoming the source of
truth for saved sessions.

## Technology and setup

- HTTP: Fastify with strict JSON Schema validation.
- Database: PostgreSQL 17 through `pg`, parameterized SQL and checksummed migrations.
- Objects: AWS SDK v3 S3 client. Local development runs RustFS; AWS S3 or another
  compatible endpoint can be configured through environment variables.
- Agent execution: the existing Pi SDK and Docker adapters.

```powershell
npm ci --ignore-scripts
npm run infra:up
npm run setup:local
npm run sandbox:build
npm run api
```

`infra:up` starts PostgreSQL on `127.0.0.1:54329`, the S3 endpoint on
`127.0.0.1:9000`, and its console on `127.0.0.1:9001`. Both services use named Docker
volumes and pinned images. The local database and object credentials in Compose
are development defaults, not production credentials. Official MinIO images were
unavailable during implementation, so RustFS supplies the local S3 interface.

`setup:local` fills missing/blank local settings in `.env`, generates a random
development API token without printing it, applies migrations and creates the
bucket. Existing model credentials and nonblank settings are preserved. On a
deployment, supply your own database/S3 credentials and run `db:migrate` and
`storage:init` explicitly. Use TLS and the provider's normal database trust settings;
the code does not disable certificate verification.

`infra:down` stops the services but keeps their volumes. Do not add `--volumes`
unless you intend to delete development database/object data.

## HTTP workflow

The API defaults to `127.0.0.1:3001`. Except for health/readiness, requests require
`Authorization: Bearer <ZUSE_API_TOKEN>`. This development identity maps to
`ZUSE_DEV_USER_ID`. GitHub OAuth is not implemented yet. Every session/run query
is scoped to the authenticated owner; a guessed ID belonging to someone else
returns 404. Clients cannot provide an owner ID or an arbitrary host directory.

Create a session with `POST /sessions` and `{"workspace":"fixture","title":"My task"}`.
`fixture` is a server-configured alias, not a client-supplied filesystem path.
Configure trusted imports with `ZUSE_WORKSPACES_JSON`. GitHub cloning comes in
Phase 7; the API intentionally does not accept arbitrary repository/clone URLs yet.

Start work with `POST /sessions/<id>/runs` and `{"instruction":"...","requestId":"<uuid>"}`.
Reuse the same UUID and instruction for retries in that session, even after completion.
Changing the instruction under the same ID returns 409. Use a fresh ID to intentionally repeat a task.
Older clients may omit the ID and receive no retry protection. A successful submission returns
202 and a `run_id`. Inspect `GET /runs/<id>`, `GET /runs/<id>/events`, and
`GET /sessions/<id>/history`. Follow-ups use the same run-creation endpoint.
History includes user-facing text and tool activity; thinking blocks are excluded.

| Route | Behavior |
|---|---|
| `GET /healthz`, `GET /readyz` | Process health; PostgreSQL/S3 readiness |
| `GET /models`, `GET /workspaces` | Configured model and trusted workspace aliases |
| `POST /sessions`, `GET /sessions` | Create and list owned sessions |
| `GET /sessions/:id`, `PATCH /sessions/:id` | Inspect or rename a session |
| `GET /sessions/:id/history`, `GET /sessions/:id/runs` | Inspect saved conversation and runs |
| `POST /sessions/:id/runs`, `GET /runs/:id` | Submit instructions and inspect durable run state |
| `POST /runs/:id/cancel` | Persist cancellation and signal the executor |
| `GET /runs/:id/events?after=<sequence>` | Ordered persisted activity as paginated JSON; SSE is deferred |
| `DELETE /sessions/:id` | Soft-delete inactive metadata and delete its S3 objects; repeatable |

Deletion returns 409 while work is queued or execution holds the session; cancel
first and wait for cleanup. Phase 5 publishes terminal state after cleanup. Old metadata
remains soft-deleted for future cleanup; deleted sessions cannot be read or run.
HTTP 204 confirms storage cleanup. HTTP 202 means deletion was recorded and
the worker will retry object cleanup automatically.

## Persistence and execution guarantees

The schema stores `users`, `sessions`, `runs`, `checkpoints`, `events` and migration
versions. A partial unique index prevents two queued/running records in one session.
PostgreSQL advisory locks protect live session mutation across app processes;
loss of a storage connection prevents further checkpoint writes.

Checkpoint archives and matching Pi JSONL are uploaded under immutable S3 keys
before a transaction publishes their database pointer. Hashes are verified before
restoration. Failed object uploads leave the old pointer unchanged. When a database
COMMIT response is ambiguous, uploaded objects are retained rather than risking
deletion of a successfully published checkpoint. See the [storage retention policy](../README.md#run)
for cleanup of abandoned uploads and older checkpoint versions.

The app uses disposable OS-temp directories only to stage archive upload/download.
They are removed when the session store closes. `.zuse/sessions/` is not used by
the default database backend. Prior filesystem sessions are untouched and remain
available via `npm run dev -- --storage local --session <old-id>`.

The CLI now defaults to PostgreSQL/S3 too:

```powershell
npm run dev
npm run dev -- --list
npm run dev -- --session <database-session-id>
```

## Background execution

Phase 5 implements Redis/BullMQ delivery through a transactional outbox. HTTP 202
means the instruction is durably recorded; a separate worker executes it. API
shutdown does not cancel queued or running work. Execution leases and attempt
tokens guard tool admission, checkpoints and final state. See [Phase 5](phase-5.md)
for operation, cancellation, deadlines and interrupted-worker recovery.

Worker concurrency defaults to two. Weekly/hourly model and compute quotas are
implemented in [Phase 6](phase-6.md). Worker jobs remove their sandbox after checkpointing and cleanup; the
direct interactive CLI retains the 15-minute idle policy.

GitHub login/repositories/PRs, SSE, frontend UI, deployment packaging, cloud resource
provisioning, retention quotas and the public multi-tenant isolation gate remain
later phases. Development bearer authentication is not the final login system.

## Verification

```powershell
npm run build
npm test
npm run test:docker
npm run test:api
```

API integration tests require local Compose services and the sandbox image. They
create an isolated PostgreSQL schema and temporary S3 bucket, test real Docker/Pi
runs with a scripted model endpoint, then remove only their own data. Tests cover
idempotent migrations, validation, ownership, concurrent submissions, database
constraints, S3-backed follow-ups through a new API instance, cancellation through
another API instance, upload failure atomicity, event ordering and deletion.
