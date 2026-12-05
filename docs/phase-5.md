<!-- Explains durable run delivery, worker claims, execution fencing, failure recovery and how to operate the separate worker. -->
# Phase 5: durable background execution

The API no longer executes agent runs. It atomically stores a queued run and an
outbox record in PostgreSQL, returns 202, and can exit without cancelling that work.
A separate BullMQ worker publishes outbox notifications through Redis and runs Pi
outside the Docker sandbox. Queue messages contain only run IDs; instructions,
ownership and model settings come from PostgreSQL.

```text
API → PostgreSQL [queued run + outbox]
                   ↓ worker dispatcher
                 Redis / BullMQ → worker → Pi → attempt-specific Docker container
                                     ↘ PostgreSQL leases/events + S3 checkpoints
```

## Start

```powershell
npm run infra:up
npm run setup:local
npm run api
# In another terminal:
npm run worker
```

Compose adds Redis on `127.0.0.1:63799`, with append-only persistence, a named volume,
and no key eviction. Setup adds the missing Redis URL and applies migration 002
without changing existing credentials. Stop any old Phase 4 API before upgrading.
The API does not require the model API key; the worker and direct CLI do.
Development uses the same `.env` for convenience, but deployment environments can
give the upstream key only to the worker.

`REDIS_URL` supports `redis://` and TLS `rediss://`. `ZUSE_QUEUE_PREFIX` isolates
queues. Worker concurrency defaults to two (maximum four), and the PostgreSQL
execution lease defaults to 30 seconds with a 500 ms control/heartbeat check.
`ZUSE_EXECUTION_HOST` identifies one Docker daemon: workers sharing that daemon
must use the same value, and workers on different daemons must use distinct values.

The terminal CLI remains a direct development interface; use API + worker for
durable background delivery. Initial trusted-fixture session import still happens
during API session creation. Agent instructions, tools and subsequent container
lifecycle run in the worker. GitHub import is a later phase.

## Delivery and claims

- A PostgreSQL transaction inserts both run and outbox. Redis can be unavailable
  when the API accepts a request; the durable row waits for publication.
- The dispatcher retries publication and scans queued rows even if publication
  was previously acknowledged. Missing Redis jobs are reconstructed. Stable job
  IDs deduplicate broker notifications; conditional database claims are the final
  execution guard, including notifications with different broker job IDs.
- A worker takes the session advisory lock and atomically changes `queued` to
  `running`, recording a fresh token, worker ID, execution host, deadline and lease.
- Notifications for terminal runs do nothing. A delivery for a currently running
  run waits/retries without starting another agent. Safe pre-claim failures can
  retry; a partially executed run is never automatically replayed.

There is no claim of exactly-once arbitrary external side effects. This phase
provides guarded execution claims and duplicate-delivery suppression. Each new
HTTP submission remains a new instruction; HTTP idempotency keys are not yet added.

## Fencing and cleanup

Checkpoint publication, run history and events require the current unexpired
database token. Remote tool admission checks the lease too. A lost PostgreSQL
connection or failed heartbeat aborts execution and prevents further publication.
Attempt containers include the lease UUID in their names and labels, so delayed
cleanup from an old worker cannot remove a newer attempt's container.

Terminal run state and its final event are published atomically only after sandbox
cleanup is confirmed. This keeps another instruction from starting while old
processes still execute. If termination cannot be confirmed, the run stays blocked
until reconciliation succeeds. A failed checkpoint preserves the last committed
pair; automatic worker cleanup can discard later unsaved edits, which are never
represented as recovered work.

## Failure behavior

| Condition | Result |
|---|---|
| Browser disconnect or API exit | Accepted runs remain queued/running in the worker |
| Redis publication failure | PostgreSQL outbox retries; accepted instructions are retained |
| Redis jobs removed before claim | Dispatcher reconstructs notifications from queued records |
| Duplicate or stalled delivery | Database status/claim prevents duplicate agent execution |
| Cancellation while queued | Database atomically cancels it; worker never calls the model |
| Cancellation while running | Worker observes the flag, aborts Pi and stops tool processes |
| Run deadline | Aborts execution and records `timed_out` after cleanup |
| Worker process killed during a tool | Lease expires; a worker on that execution host verifies the checkpoint, stops the exact orphan, and marks the run failed |
| Lost lease | Stale writes/events/tools are rejected; no automatic command replay |
| Graceful worker shutdown | Stops taking jobs, aborts/drains active attempts and leaves queued work durable |

Reconciliation is independent of Redis job retry behavior. It only terminates
containers on the matching Docker execution host and only when it can acquire
the session lock. An unreachable host or a still-held advisory lock leaves the
run blocked rather than claiming its sandbox stopped. Full cross-host container
control, deployment supervision and operator recovery tooling remain deployment
work. Active runs have no elapsed-time deadline. Cancellation and lease-loss
cleanup remain mandatory; bounded archive transfer or process termination may
delay the terminal status while cleanup is confirmed.

## Verification

```powershell
npm run build
npm test
npm run test:docker
npm run test:api
```

Integration tests use isolated PostgreSQL schemas, S3 buckets and Redis prefixes.
They exercise real BullMQ delivery, API closure before execution, disconnected
publication, missing Redis notifications, duplicate deliveries, queued/running
cancellation, deadlines, a real killed worker process, stale checkpoint rejection,
and old cleanup leaving a newer container intact. Model responses are scripted;
the Pi loop and Docker execution are real.

The gateway and quotas are now implemented in [Phase 6](phase-6.md). SSE, GitHub authentication, web tools,
frontend UI and the public-isolation gate remain later phases. Older checkpoint
and transcript objects still need retention/garbage collection.
