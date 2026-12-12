# Zuse Code engineering review

12 December 2026 · First pass through the local working tree

**Recommendation** — Keep the current architecture. Make failed operations observable and recoverable before adding features. The most useful design question for each change is “If this process stops after that line, what durable evidence tells the next process what to do?”

## Read the system through one instruction

1. Start in [SessionView](../web/src/features/sessions/SessionView.tsx#L60). The browser sends an instruction. [Fastify](../src/api/app.ts#L152) validates it and passes the authenticated owner to [SessionService](../src/api/service.ts#L83). For a GitHub session, access is checked again.
2. [submitRun](../src/jobs/runs.ts#L11) checks ownership, session state and allowances under lock. It commits a queued run and an outbox row together. The outbox is a durable to-do list for dispatch. [RunQueue](../src/jobs/queue.ts#L14) can reconstruct missing jobs from PostgreSQL if Redis loses them. A successful HTTP response means accepted, with execution still ahead.
3. [AgentWorker](../src/jobs/worker.ts#L108) opens the session and claims work. An advisory lock excludes another writer for that session. A lease expires unless renewed. The token on [event and completion writes](../src/jobs/runs.ts#L57) lets PostgreSQL reject a former worker that resumes late. These mechanisms address different failures. Read the [worker crash test](../test/integration/jobs.test.ts#L128) alongside them.
4. [Pi](../src/agent.ts#L65) runs in the worker. Its file and shell tools use explicit remote adapters. [Docker](../src/sandbox/docker.ts#L74) limits the coding container and disables its network. Provisioning has different permissions. The local CLI and evaluation harness have their own execution paths. A passing CLI test covers only part of the product.
5. [Checkpoint publication](../src/sessions/postgres-store.ts#L113) commits a database pointer after uploading immutable objects. A failed upload leaves the previous checkpoint usable. Saved files, Pi conversation history and the [browser event stream](../src/api/stream.ts) have different consumers. Restoring a timeline should never execute a command.
6. [Answering a question](../src/interactions/questions.ts#L37) creates a continuation. Repeating an identical answer returns its existing ID. [Publishing](../src/publishing/service.ts#L40) binds approval to a reviewed revision and destination. The [publisher](../src/publishing/worker.ts#L128) checks GitHub for a branch or PR after an uncertain response. A lost response can mean a write succeeded.

## Findings, in priority order

These are source observations and predicted consequences unless a reproduction is listed. Priority assumes local development. Public access has a separate release gate below.

### High · Deletion can finish only halfway

[SessionService.remove](../src/api/service.ts#L130) commits the deleted status, then deletes objects, then clears storage accounting. If the process stops after the commit, the [sidebar query](../src/db/repository.ts#L43) hides the session while [usage](../src/quotas/budgets.ts#L72) still counts its bytes. Stopping after object removal can leave charges for absent files. Repeating DELETE with the known ID is supported. I found no automatic retry for hidden sessions. [Inventory](../src/quotas/inventory.ts) only adds missing entries.

Keep immediate loss of access. Record pending cleanup in the same transaction as deletion. Retry idempotently under the session lock, clear the ledger and mark completion together after object removal succeeds. Preserve conservative accounting while removal is uncertain. Treat old deleted sessions explicitly during migration. Separately decide how long to retain database instructions, events and answers. Hiding a session does not erase those records.

### High · Publishing can stall silently

[PublishingWorker.start](../src/publishing/worker.ts#L24) discards queue errors, consumer rejection and periodic maintenance errors. Its timer can enqueue work even after the consumer exits. [AgentWorker](../src/jobs/worker.ts#L51) supervises its consumer and refreshes a health key. [Readiness](../src/jobs/health.ts#L9) checks that key and the sandbox image. It can stay green with no functioning publisher. An approved queued publication also blocks session deletion.

Supervise the publishing consumer, surface sanitized failures and track the last successful maintenance cycle independently. Distinguish unavailable publishing from unavailable execution, especially in development mode. Keep remote reconciliation before repeating writes.

### Medium · A repeated request can be mistaken for a second instruction

[Run submission](../src/jobs/runs.ts#L11) assigns a new ID each time. A retry while active gets a conflict. A retry after completion can execute again. Queue deduplication cannot recognize two different run IDs. This matters if a response is lost and a user retries. The browser does not need to retry automatically for this to occur.

Generate a request ID once per user intent. Scope it to the owner and session, compare the payload, and return the original ID on a matching retry before active-run checks. Preserve access checks. A fresh intentional submission of identical text should still work. Consider session creation separately, since it also provisions resources.

### Medium · Repository selection can get stuck

[useNewSession](../web/src/features/sessions/hooks/useNewSession.ts#L105) sets discovering while fetching repositories. Switch to Public repository before completion. The old request aborts and skips its final reset. The next effect returns early with no installation. [Load branches](../web/src/features/sessions/components/RepositoryFields.tsx#L130) can stay disabled. Branch loading also lacks cancellation when the source changes. Give each request a source identity and clear obsolete loading state. Ignore late results from another source.

### Medium · Long sessions lose access to earlier timeline entries

[Repository.runs](../src/db/repository.ts#L54) returns the latest 100 runs. The [route](../src/api/app.ts#L151) offers no older-page cursor. [useSession](../web/src/features/sessions/hooks/useSession.ts) pages events inside each run but cannot fetch run 101 counting backwards. This is a display limit. The database still has the older rows. On reopening, the hook also eagerly downloads all events for the returned runs and polls four endpoints every three seconds even when idle.

Add stable pagination by creation time and ID, load older activity on demand and measure request volume before changing polling. Keep reconnect replay and question/publication updates intact.

## Where to simplify

| Decision | Why |
| --- | --- |
| Share the allowance checks in [new runs](../src/jobs/runs.ts#L22) and [continuations](../src/interactions/questions.ts#L43) | Both check active capacity and reserve estimates against hourly and weekly usage. Pass the transaction client and model settings. Keep question checkpoint validation, retry handling and status transitions in their callers. |
| Separate publisher supervision from publishing rules | Reuse consumer restart and health behavior once both workers have failure tests. Keep GitHub reconciliation specific to publishing. An interrupted shell command and an uncertain PR write need different recovery policies. |
| Reconsider retry layers | Both queues specify 10,000 attempts with fixed delay. Database scans repair jobs and publishing also has its own transient retry policy. Document which failures each layer owns and measure retry traffic before tuning. Queue attempts do not equal GitHub writes. |
| Keep the [global quota lock](../src/quotas/budgets.ts#L10) for now | It serializes unrelated users but makes global admission easier to reason about. Measure lock waits under concurrent load before splitting it. Preserve global capacity tests if changing lock order. |

Avoid a new workflow framework or another service for cleanup. The existing database and worker already support durable intent and periodic reconciliation.

## Security and public release

The [request hook](../src/api/app.ts#L24) checks origin on cookie-authenticated mutations. Owner-scoped queries, explicit tool adapters and revision-bound approval are valuable controls. Keep regression tests for cross-owner reads and writes, revoked GitHub access, changed approval destinations and stale workers. Review logs for secrets before adding diagnostics.

The [V1 isolation requirement](../spec.md#L93) remains open. Keep this deployment private. Document how untrusted repository code is separated from worker credentials, other workspaces and network-enabled provisioning. Require independent isolation review and repeatable boundary tests before public use. Define retention for checkpoints, abandoned uploads, conversation records and backups. Resolve or explicitly assess dependency findings using a fresh audit of both lockfiles. The README count is historical. This review did not validate a public deployment or establish a current vulnerability count.

## Proposed roadmap after Phase 10

Milestone 1 is complete on a Windows host with working Git Bash. The remaining rows are proposed work.

| Order | Work | Evidence needed to finish |
| --- | --- | --- |
| 1 | Establish a trustworthy test baseline | Check Bash independently in the runner. Bound scripted model replies in the offline-loop test, report sanitized failing tool details, and get the full suite green on a supported host. A missing shell must produce an actionable failure. |
| 2 | Make deletion recoverable | Simulate failure after the database commit, partial object deletion and interruption before ledger cleanup. Restart, retry twice, verify access stays denied, objects disappear, quota recovers and another session is untouched. |
| 3 | Supervise publishing | Force consumer exit and maintenance failure independently. Observe degraded status and recovery. Simulate a lost GitHub response and verify one PR and no unapproved revision. |
| 4 | Make run submission safe to retry | Race two requests, lose the first response, retry after completion and vary the payload. Prove one run and one outbox row per intent, including owner isolation. |
| 5 | Repair repository switching | Delay installation and branch responses in Playwright, switch sources and finish loading the new selection without stale branches or a stuck button. This is an independent first UI exercise. |
| 6 | Make history navigable | Seed 101 runs and a run with over 1,000 events. Page backwards during a new run, reconnect and verify ordered, complete, duplicate-free activity. Record initial transfer size and idle request rate. |
| 7 | Make regression evidence repeatable | Run typecheck and scripted tests on changes. Run isolated Docker, API and browser checks with their prerequisites. Track [agent evaluations](../evals/README.md) separately by model, configuration and task set. Separate infrastructure failures from wrong answers. |

The public release gate applies regardless of milestone order. If public hosting becomes the immediate goal, move isolation and retention design ahead of feature work.

## Baseline and verification

Windows, Node 25.2.1. Typecheck passed. The initial `npm test` run passed 50 of 53. Three failures in [agent.test.ts](../test/agent.test.ts) covered the Pi fixture, offline installation loop and Bash cancellation. In a diagnostic rerun of the first test, read and edit succeeded, then Bash returned 3221225794. Standalone Git Bash running `printf ok` returned the same 32-bit value, displayed as -1073741502. Docker, API integration, browser, Python evaluation and live-provider suites were outside this pass.

**Follow-up** — The unchanged suite passed 53/53 with working Git Bash. The restricted runner reproduced an MSYS access error before Bash could execute commands. With [direct guard tests](../test/repetition.test.ts) and the updated [agent fixtures](../test/agent.test.ts), two full runs passed 57/57. The blocked-shell check now reports the startup error on the unexpected sixth request. Cancellation waits for a live child and verifies its exit. See [test prerequisites](../README.md#verify).

**Exercise** — Compare the offline test with [RepeatedToolGuard](../src/tools/repetition.ts#L11). A successful read clears the identical-failure counter but preserves the offline counter. Only a recognized offline error increments that second counter. Explain why the healthy fixture stops at request five and why a broken shell reaches request six.
