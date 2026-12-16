<!-- Explains exact reviews, publication approval, GitHub permissions and durable job recovery. -->
# Phase 9 — review and approved publishing

The API now builds immutable reviews, exports binary-safe patches and publishes
an explicitly approved snapshot to a task branch and PR. UI controls are available in
[Phase 10](phase-10.md). In a GitHub session, the coding agent can call
`preparePullRequest` to save suggested text in the current turn. The review
reads that text from the checkpoint. The agent has no GitHub write credentials
and cannot approve or queue a publication.

## Setup and permissions

Run `npm ci --ignore-scripts`, `npm run infra:up`, `npm run setup:local` and
`npm run sandbox:build`. Start `npm run api` and `npm run worker` separately.
Setup applies migration 006; the image includes the new offline review helper.
The worker starts separate coding and publication queues. Review/patch export
also works for saved development workspaces without GitHub configuration.

Register/configure the App using [Phase 7](phase-7.md). Publishing needs
**Contents: Read and write**, **Pull requests: Read and write**, destination
installation access and the user's current write permission. Workflow changes
additionally need **Workflows: Read and write**. Approve new permissions on
existing installations after changing the App. Write tokens are scoped to one
repository, with workflow permission only when the reviewed revision needs it.
Workflow detection also compares the previous published tree, so a revert cannot
silently omit the permission merely because the original net diff is empty.

GitHub's [fork API](https://docs.github.com/en/rest/repos/forks#create-a-fork)
has additional creation permissions and requires source installation access and
all-repository installation access on the destination account. Forking can be
asynchronous. Not every public repository can therefore be forked through this
App. Existing authorized forks and patch export are alternatives. Fork creation
always needs explicit consent in the approved plan. See also
[reference permissions](https://docs.github.com/en/rest/git/refs) and
[PR APIs](https://docs.github.com/en/rest/pulls/pulls).

Real GitHub publishing has not been exercised: tests use scripted GitHub
responses. Account-specific verification needs your configured App and write
permissions. Implementation testing changed no real GitHub repositories or PRs.

## API workflow

| Endpoint | Purpose |
|---|---|
| `POST /sessions/:id/reviews` | Review the latest committed checkpoint |
| `GET /sessions/:id/reviews` | Recent reviews |
| `GET /reviews/:id` | Changes, revision, summary and command evidence |
| `GET /reviews/:id/patch` | Download the exact binary Git patch |
| `POST /reviews/:id/publish-plan` | Prepare a destination and PR metadata |
| `GET /sessions/:id/publications` | Plans and outcomes |
| `GET /publications/:id` | Inspect plan, approval hash and progress |
| `POST /publications/:id/approve` | Approve and queue that exact plan |
| `POST /publications/:id/retry` | Retry a failed approved plan |
| `GET /publications/:id/events?after=0` | Ordered persistent progress events |

All endpoints are owner-scoped with existing authentication/Origin checks.
Prepare a plan with `{ "mode": "direct", "installationId": 123,
"title": "Fix validation", "body": "Reviewed changes and actual checks" }`.
Direct mode targets the original repository; another user's public repository
uses `mode: "fork"`. A fork targets the signed-in user's account, with optional
`forkName`. Authorized organization repositories support direct publishing.

Inspect the returned plan and review. Approve with `{ "approvalHash": "<returned
approval_hash>", "approveFork": true }`. Fork consent is required only when the
plan creates a fork. The hash binds the revision, destination, expected branch
head, base branch, title/body, workflow requirement and fork action. Preparing a
plan creates no commits, refs, forks, PRs or write tokens.

Approval rejects changed checkpoints and queued/running agent work. Repeated
identical approval returns the same publication ID. SQL constraints prohibit
unapproved executable jobs and concurrent publications in one session. Approved
queued state commits atomically and survives API/Redis interruption.

After approval, coding may continue: publishing reads only its immutable artifact.
Later edits need another review/approval and cannot enter that job. Deletion is
blocked while publishing is queued/running. A waiting question may be reviewed
because its workspace is already committed and not executing tools.

## Review accuracy

Review creation holds the session lock and restores two offline containers: the
original trusted Git baseline and the current workspace. A bounded file transfer
copies regular files, directories and symlinks while excluding sandbox `.git`
metadata. The clean baseline stages those files and computes the complete tree,
diff and changed blobs. Altered sandbox HEAD/index/config/hooks/filters cannot
define the published revision. Repository scripts are not executed.

Git ignore rules apply to new files. Tracked modifications, deletions, Git-detected
renames, binary content, executable bits and symlinks are included. The patch is
generated from the same tree approved for publication. GitHub baselines must match
the original selected commit; development workspaces get a temporary Git baseline.

The artifact contains a file summary, a saved agent report when present, and
recorded shell commands/results from paired Pi history. The agent report is not
test evidence. Reviews do not rerun tests or invent passing checks. Immutable S3
artifacts have SHA-256 checksums and count toward owner storage quota.

## Publishing and recovery

The publisher rechecks access and artifact integrity. GitHub's Git-data APIs create
the approved blobs/tree/commit; returned object hashes are verified. The task
branch is created or fast-forwarded, never force-updated. Unexpected remote heads
fail instead of being overwritten. Later commits descend from the session's
previous publication. The first job creates a PR; later revisions update that
same open PR, identified by repository/head/base and a session marker.

Closed, merged or conflicting PRs require user action; jobs do not reopen, merge
or silently replace them. Coding and patch export remain available. Other GitHub
actors can change the branch afterward; recorded commit SHAs describe this job's
actual outcome.

Advisory locks and renewable PostgreSQL tokens fence publishers. Approved SQL
rows act as the outbox and missing Redis jobs are repaired. Expired claims can be
recovered after lock/lease release. Commit and destination state are saved as
progress. Retries inspect existing refs/PRs before repeating mutations, reconciling
lost responses against the original approved artifact. Unreferenced Git objects
may be uploaded again after uncertain creation; live workspace files are never
substituted. A graceful worker stop requeues interrupted approved work for the
next worker. Transient failures receive up to three delayed attempts. Explicit
retry keeps the same approval after a user resolves the error; newer publications
block stale retries.

## Limits, files and verification

Defaults: `ZUSE_REVIEW_HOURLY_LIMIT=20` builds/user/rolling hour,
`ZUSE_PUBLISH_HOURLY_LIMIT=20` new approvals/user/rolling hour, and
`ZUSE_PUBLISH_MAX_RETRIES=5` explicit retries/publication. Reviews reserve two
deployment sandbox slots. Review containers stay offline and auto-remove after
twenty minutes. Bounds are 50,000 filesystem entries, 16 MiB/file, 512 MiB copied
content, 16 MiB changed blob content and a 64 MiB artifact. Large ignored directories
can hit transfer limits; Git submodules are rejected explicitly.

Main files: `src/review/`, `src/publishing/`, `docker/sandbox/review.ts` and
`migrations/006_publishing.sql`. Routes are in `src/api/app.ts`; the worker entrypoint
starts both queues.

Run `npm run build`, `npm test`, `npm run test:api` and `npm run test:docker`.
Tests apply binary patches to clean checkouts and compare exact Git trees. They
cover hostile Git metadata, rename/delete/mode/symlink changes, ownership, stale
approvals, immutable snapshots despite later edits, duplicate jobs, lost responses,
expired claims, fork consent, revoked access, conflicting heads and explicit retry.

A local check against an existing saved Phase 5 demo session also passed: the
review identified the added `phase5-proof.txt` and recovered one recorded shell
command from its paired native history. Its workspace was not modified.
