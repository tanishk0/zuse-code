<!-- Documents trusted model admission, quota semantics, configuration and verification for Phase 6. -->
# Phase 6 — model gateway and quotas

The product execution path is now:

```text
API → PostgreSQL/outbox → BullMQ worker → Pi → trusted model gateway → NVIDIA
                                      ↓          ↓
                                    Docker    PostgreSQL usage ledger
```

The gateway is a module in the trusted worker, using Pi 1.8.0's provider
`streamSimple` hook. It can become a separate service later without moving the
agent into Docker. It owns the upstream key and fixed endpoint; the Pi session
receives a placeholder credential. The API needs no model key. Sandbox tools
receive no model credentials or quota authority.

Only the deployment's current `ZUSE_MODEL` and endpoint are enabled. Sessions
cannot substitute another model/endpoint or increase the deployment's context
and output caps. Changing those settings can make old sessions ineligible;
create a session with the new settings. Multiple model registration/selection
remains future work once the initial models are chosen.

## Run

```powershell
npm run infra:up
npm run setup:local
npm run api
# Another terminal:
npm run worker
```

Setup applies migration 003 and inventories existing session objects in S3 so
pre-quota archives and histories count toward storage. It preserves credentials.
Run setup with workers stopped when upgrading an existing deployment. Both API
and worker check for migration 003. Every instance must use the same quota
configuration and PostgreSQL database. No separate gateway process is required.

The direct `npm run dev` CLI is trusted development tooling. It connects directly
to the configured provider, bypasses token/run admission, and must not be exposed
as a user execution endpoint. PostgreSQL-backed CLI uploads still count toward
storage. The public product path is the authenticated API plus worker.

## Defaults

All limits are positive configurable integers; see `.env.example`.

| Setting | Default | Meaning |
|---|---:|---|
| `ZUSE_WEEKLY_TOKENS` | 500,000 | Per user, across sessions; Monday 00:00 UTC reset |
| `ZUSE_HOURLY_TOKENS` | 50,000 | Per user; calendar hour UTC reset |
| `ZUSE_PROVIDER_RPM` | 30 | Deployment-wide rolling 60-second request count |
| `ZUSE_PROVIDER_CONCURRENCY` | 2 | Deployment-wide outstanding model reservations |
| `ZUSE_MODEL_REQUEST_TIMEOUT_MS` | 60,000 | Model request timeout |
| `ZUSE_USER_ACTIVE_RUNS` | 1 | Queued plus running instructions per user |
| `ZUSE_GLOBAL_SANDBOXES` | 4 | Running jobs plus initializing workspace imports |
| `ZUSE_MAX_RUN_MS` | 120,000 | Upper bound on the saved session's run timeout |
| `ZUSE_HOURLY_COMPUTE_MS` | 900,000 | 15 minutes of admitted run time per UTC hour |
| `ZUSE_DAILY_COMPUTE_MS` | 3,600,000 | 60 minutes of admitted run time per UTC day |
| `ZUSE_SAVED_WORKSPACES` | 20 | Nondeleted sessions per user |
| `ZUSE_STORAGE_BYTES` | 1,073,741,824 | 1 GiB reserved immutable object bytes per user |

These provider settings are local protection defaults, not a verified entitlement
for the configured NVIDIA key. NVIDIA says rates vary by model/account and directs
users to their account on build.nvidia.com: [official NVIDIA FAQ](https://forums.developer.nvidia.com/t/nvidia-nim-faq/300317).
An upstream 429 fails the request without automatic SDK retries. The user can
send a new instruction later; edits are never automatically replayed.

## Accounting and failures

All admissions use a short PostgreSQL transaction and a shared advisory lock.
Workers cannot race past a user's allowance, the global request rate, or compute
capacity by using different sessions or processes. Redis is not the usage ledger.

Before a model call, the gateway verifies the running lease, cancellation flag
and deadline. It reserves a complete configured context window. This deliberately
avoids relying on an approximate tokenizer: a 32,768-token context requires at
least 32,768 remaining tokens to start a call, even if its actual prompt is small.
The adapter clamps generation to the configured output cap. Before sending,
the gateway checks serialized UTF-8 payload bytes plus framing headroom and the
output cap against the reserved window; this is deliberately stricter than Pi's
token estimate. Locally rejected requests are reconciled to zero. Payloads are
also bounded to 2 MiB. An unusually large context configuration can therefore be
ineligible under the hourly allowance; raise the allowance or lower that cap.

On successful completion, the gateway commits Pi's reported total token usage
before delivering the final model response. This includes cached tokens counted
by Pi's total. Missing/zero usage, errors, cancellation and uncertain disconnections
retain the full reservation. Reconciliation is idempotent. A process crash keeps
that charge, and another admission closes its provider slot after the request
timeout plus 30 seconds. Outstanding reservations count across UTC reset
boundaries. Remote provider processing may continue after a disconnected client;
the ledger keeps its conservative charge and cannot prove remote cancellation.

Submission limits queued and running work across a user's sessions. Claiming a
job reserves its full bounded duration against hourly and daily compute. An
insufficient compute allowance fails the queued run with a persisted explanatory
event before sandbox restoration. Full deployment capacity leaves work queued.
Completed cleanup reconciles compute to elapsed time, capped at the reserved
duration; crashed/uncertain runs retain the full charge. Compute is attributed
to the UTC period when the run starts. It is an execution-time allowance, not
measured CPU billing. Initial imports and cleanup overhead beyond the deadline
are bounded by existing Docker/archive timeouts but are not charged as run time.

Storage reserves bytes before uploading each immutable archive or history
version. Older versions and uncertain/failed uploads still count; a failed
checkpoint cannot refund capacity and then keep orphan objects for free.
Deleting a session releases its ledger entries only after S3 prefix deletion
succeeds. Initializing sessions count toward capacity until they become ready
or failed. An API crash during initial import can leave one blocked; automated
initial-import recovery and historical-object garbage collection remain deployment
work. The direct CLI is outside global sandbox admission.

`GET /usage` requires normal API authentication and returns only that user's
tokens, remaining allowance, compute, stored bytes, limits and UTC reset times.
Queued/run conflicts and quota exhaustion produce clear API or persisted run
errors. Pricing, billed costs and paid tiers are not implemented.

## Files and verification

- `src/quotas/config.ts`: environment settings and defaults.
- `src/quotas/budgets.ts`: durable token reservations, usage reads and storage admission.
- `src/quotas/gateway.ts`: Pi streaming hook, upstream credentials, caps and reconciliation.
- `src/quotas/inventory.ts`: idempotent inventory of older S3 objects.
- `migrations/003_quotas.sql`: request/storage ledger and run compute charge.
- `src/jobs/runs.ts`, `worker.ts`: run admission, compute reservations and mandatory gateway use.
- `src/sessions/postgres-store.ts`: storage admission before upload.
- `src/api/app.ts`, `service.ts`, `src/db/repository.ts`: usage visibility, workspace caps and deletion refunds.
- `test/integration/quotas.test.ts`: concurrent budgets, global throttling/capacity, lease rejection, compute and real Pi gateway streaming.

Run `npm run build`, `npm test`, `npm run test:docker` and `npm run test:api`.
Integration tests use isolated local schemas/buckets/queue prefixes and scripted
model responses. They do not consume paid or free-tier NVIDIA model tokens.
An additional live NVIDIA smoke task passed through the real worker, gateway
and Docker read tool. Its two 32,768-token reservations reconciled to 2,513 and
2,605 reported tokens (5,118 total); the run completed and its container stopped.
GitHub authentication is implemented in [Phase 7](phase-7.md), with real App setup
still required. The Docker public-isolation gate still precedes a public release.
