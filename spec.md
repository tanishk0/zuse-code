<!-- Defines the agreed V1 product behavior, architecture, implementation phases and acceptance gates. -->
# Zuse Code — V1 Specification

## 1. Goal

Build an open-source, browser-based cloud coding agent inspired by the core Claude Code experience. The project demonstrates reliable cloud execution, infrastructure and good UI/UX. Users connect GitHub, select a repository and model, and submit natural-language instructions. The agent explores, edits and tests real code in an isolated workspace, streams its activity and returns reviewable changes. Execution continues when the browser closes.

Use **Pi's TypeScript SDK as the agent harness in a trusted backend worker, outside the sandbox**. Tools execute remotely inside the sandbox. Do not implement a second agent loop, model adapter or context compaction engine. Reuse Pi's tool implementations with remote operations where supported; add remote adapters where necessary. Use TypeScript throughout the frontend, API, worker and integration code.

## 2. V1 user flow

1. Sign in with GitHub OAuth. Connect a GitHub App installation to grant repository access where required.
2. Create a session for one repository, select a starting branch (defaulting to the repository's default branch), and choose one of two or three built-in models. Model choices will be finalized later; initially use NVIDIA-hosted models available through build.nvidia.com. Users do not supply API keys.
3. Provision a dedicated Docker sandbox, clone an independent repository copy and record the initial commit SHA. Users working on the same repository have separate sandboxes, copies, conversations and branches.
4. Submit an instruction. The API queues a run and immediately returns its ID. A trusted worker starts or reopens a Pi SDK session and directs tool execution to the session's sandbox.
5. Stream assistant text, tool calls, tool results and run status. The user can stop execution or answer an agent question. Mid-run steering is out of scope.
6. On completion, failure, cancellation or timeout, retain available changes and show the actual outcome, a change summary and test results when tests were run.
7. Review the cumulative diff, export a patch, explicitly approve publishing, or send a follow-up in the same session. Publishing creates a PR or updates that session's existing PR.
8. Stop idle compute after 15 minutes while preserving the workspace and Pi session. Restore saved data into a new sandbox when necessary for a later instruction.

Sessions are open-ended. A completed run or created PR does not close the session or imply that the user's task was solved. Follow-ups retain the conversation and saved workspace; users may never choose to publish a PR.

## 3. Stack and architecture

| Layer | Technology |
|---|---|
| Frontend | React, Vite, TypeScript, Tailwind, shadcn/ui |
| API | Node.js, TypeScript, Fastify with JSON Schema validation |
| Database | PostgreSQL, pg client, versioned checksummed SQL migrations |
| Jobs | Redis + BullMQ with TypeScript workers |
| Agent | Pi coding-agent TypeScript SDK inside a trusted worker, outside the sandbox |
| Workspace storage | S3-compatible object storage through AWS SDK v3; RustFS for local development |
| Sandbox | Docker for V1 development; public release subject to the isolation gate below |
| Streaming | Server-Sent Events (SSE) |
| Authentication | GitHub OAuth for login; GitHub App for repository authorization |
| Testing | TypeScript tests for runtime/API/worker; frontend tests for critical flows |
| Local infrastructure | Docker Compose |

```text
Browser -- HTTP / SSE --> TypeScript API --> PostgreSQL
                               |
                         Redis job queue
                               |
                         TypeScript worker + Pi SDK
                               | Remote tool calls / results
                         Docker sandbox
                         [Git + workspace + tool execution]

Trusted worker --> Model gateway --> LLM provider

Trusted GitHub integration --> authorized clone / approved push / PR
Durable storage             --> workspace checkpoints + Pi session data
```

The API owns product endpoints and authorization. PostgreSQL owns durable product state. The queue schedules work. The worker owns runs, checkpoints and sandbox lifecycle, and hosts one Pi agent per active session. Pi owns agent execution, conversation history and context compaction. Zuse persists Pi's session data outside disposable compute. The sandbox executes tools and holds repository files; it does not host the agent loop or model credentials. The trusted model gateway owns upstream credentials and usage enforcement. The trusted GitHub integration owns installation credentials and approved publishing. These are logical responsibilities and need not be separate deployed services. No agent swarm or separate two-sided tool queue is required for V1.

Do not introduce another agent framework or model adapter. Choose remaining TypeScript libraries during milestone design without silently expanding scope.

## 4. GitHub access and publishing

GitHub OAuth authenticates the user; it does not by itself grant a GitHub App access to repositories. Respect both the user's current repository permissions and the app installation's permissions. Tasks and transcripts are visible only to their owner, even when several users work on the same repository.

| Repository | Clone and edit | Push and create PR |
|---|---|---|
| User's own repository | Yes, with required access | Yes, with required permissions |
| Organization repository | If authorized | If authorized |
| Someone else's public repository | Yes | Through a user-authorized fork |
| Someone else's private repository | If authorized | If authorized |

- One repository per session in V1. Different repositories use separate sessions. Use independent clones for isolation; Git worktrees are not required.
- Use a GitHub App private key to obtain short-lived installation access tokens in trusted infrastructure. Refresh credentials when needed and recheck authorization for protected actions. Keep the private key and installation tokens out of the untrusted sandbox; broker authenticated Git operations through the trusted integration.
- Validate repository identity, clone URL and selected branch. Never accept arbitrary clone protocols or credential-bearing URLs.
- Never push without explicit user approval. Before Create PR or Update PR, show the proposed changes and destination. Approval applies to that revision and destination, not to future agent edits. Publish only the approved revision; serialize publishing against workspace mutation or use an immutable snapshot.
- Create a dedicated task branch. Where direct publishing is unauthorized, offer the fork flow when permitted and obtain user approval for fork creation. Respect app installation access, organization policies and branch rules; show actionable failures.
- Subsequent approved updates in the same session target its existing PR. Show actual push/PR outcomes and links. PR creation is optional; patch export remains available.

## 5. Agent and sandbox contracts

- Pin Pi and verify SDK types, events and tool operations against that version. Host Pi in the trusted worker with durable session data per product session. Repository text must never trigger backend extension or code loading.
- Explicitly configure `read`, `write`, `edit`, `bash`, `grep`, and `find` (glob search); `ls` may also be enabled. Execute all repository operations inside the sandbox. Reuse Pi's tool implementations with remote operations where supported; some tools may require a remote execute adapter. Add trusted custom tools for web search, web fetch and ask-user. Do not load repository-supplied executable extensions or plugins.
- Web search uses a configured search provider; web fetch retrieves URLs and extracts bounded usable content. Both have timeouts, output limits and network restrictions. Provider selection remains an implementation decision.
- The agent may edit files, install dependencies, run commands and access the public internet inside the sandbox, subject to resource limits and network protections. Block private, metadata and control-plane addresses, including through redirects or DNS changes. No unrestricted access to trusted infrastructure.
- Send prompts through the SDK and consume events continuously. Map Pi events to a stable product schema. Correlate remote tool requests/results, bound output and propagate cancellation. Use Pi cancellation, then forcibly stop remaining sandbox task processes if necessary. Never fall back to executing repository tools on the trusted host.
- One logical workspace and Pi conversation per session; at most one active run per session and initially one active agent run per user. A physical container can be replaced without creating a new product session.
- Ask-user supports a question, optional choices and a free-text answer. Persist pending questions and answers. A waiting run must remain answerable after browser reconnect or idle compute shutdown; reconstruct the interaction without replaying prior tool side effects. Verify the pinned Pi integration supports this lifecycle before implementation.
- Do not accept new coding instructions during an active run; answering its pending question and stopping it remain available. Follow-ups after execution ends reuse saved history and workspace. V1 memory is Pi's built-in per-session history and context compaction; no cross-session memory system.
- Provide two or three configured tool-capable models through the trusted gateway. Verify endpoint compatibility with pinned Pi before enabling each model. Keep model access in trusted infrastructure; never expose model credentials, GitHub tokens, database credentials or host secrets in the sandbox.
- Sandboxes run as non-root with CPU, memory, disk and process limits. No Docker socket, arbitrary host filesystem mounts or privileged mode. Use controlled workspace storage and checkpoint transfer. Active work has no overall elapsed-time deadline or hourly/daily compute-time quota, for all authentication modes.
- Cancellation, timeout and deletion stop remaining task processes. Browser disconnection never cancels execution. An actively executing agent is not considered idle merely because the browser is closed.
- Stop idle compute after 15 minutes, including when waiting for input, while preserving data needed to continue. Save workspace checkpoints after completed turns and before idle shutdown or publishing; persist Pi history in trusted storage. During long runs, take periodic consistent checkpoints at safe boundaries without racing file mutations.
- Restore the last valid workspace checkpoint into a new sandbox after compute loss and associate it with the durable Pi history. Mark interrupted runs as failed; do not automatically replay partially executed commands. Users continue by answering a preserved question or sending a new instruction as appropriate; a separate Resume button is not required. Explain that work after the last successful checkpoint may be lost and retain checkpoint provenance so history is not mistaken for proof that an edit survived.
- Retain chats, pending interactions and saved work across compute shutdown. Workspace retention/expiry duration remains configurable and must be settled before deployment; do not silently treat the 15-minute idle shutdown as data expiry. If a retention policy removes workspace data, expose that state clearly. Support explicit session deletion.
- Docker alone is not the security boundary for arbitrary public users. Public release requires stronger isolation, ownership checks, network enforcement, quotas and isolation tests. Do not expose the development deployment publicly before that gate is satisfied.

## 6. Quotas and abuse prevention

No pricing, billing or paid tiers in V1. Built-in models and compute are funded by the deployment, with server-enforced limits to prevent abuse.

- Initial allowance: **500,000 input + output tokens per user per week** across all sessions and models. Also enforce a smaller hourly allowance; its value and reset semantics must be chosen before deployment.
  Phase 6 defaults to 50,000/hour, with UTC calendar-hour and Monday-week resets; both allowances are configurable. Each call conservatively reserves the full configured context window, then reconciles reported total tokens. Uncertain or missing usage retains the reservation.
- Enforce provider request-rate and concurrency limits globally, independently from token allowances. Verify the actual NVIDIA account/model limits rather than assuming a rate from this document.
- Configure per-user active-run, saved-workspace and storage limits, plus deployment-wide sandbox concurrency limits. One active agent run per user is the initial concurrency policy. Compute time is informational telemetry only; do not reserve runtime or reject active work based on elapsed-time budgets.
- Bound each sandbox's CPU, RAM, disk, process usage and stored output. No default command deadline cuts off quiet active builds or tests. Explicit tool-call timeouts, Stop, infrastructure-failure handling and worker leases remain available. Detect model connection inactivity separately; ongoing stream data resets the watchdog and has no total request-time cap.
- Account for usage atomically across concurrent requests. Reserve/check budget before provider calls, bound generation and reconcile actual reported usage afterward. Apply limits at the gateway, not only in the UI. Show remaining allowance or a clear limit-exceeded message.
- Allow a deployment-level model allowlist and model-specific caps. Model choices and restrictions can change based on observed usage; paid access is out of scope.

## 7. State and API

Minimum persisted entities:

- `User` and GitHub identity/installation associations with secure credential references.
- `Session`: id, owner_id, title, repository identity, repo_url, starting branch, base_sha, task branch, selected model, workspace_ref, pi_session_ref, checkpoint metadata, PR/fork references, status, timestamps.
- `Run`: id, session_id, instruction, status, timestamps, error, heartbeat/lease, usage, patch_ref.
- `Event`: run_id, sequence, type, payload, timestamp; unique `(run_id, sequence)`.
- Pending user questions/answers, publishing approvals bound to a revision/destination, publishing operation status and quota usage records.

Run states: `queued → running ↔ waiting_for_input → completed | failed | cancelled | timed_out`. Queued runs may also fail or be cancelled. Waiting is durable product state and need not imply live compute. Session lifecycle is separate from run status; completed runs do not close sessions.

Make claims, quota updates and terminal transitions atomic. Reconcile queued database records with queue jobs; duplicate delivery must not execute a run twice. A stale worker lease requires termination or isolation of its execution before another run can use the session. Record interrupted runs as failed instead of replaying edits.

API capabilities (exact routes finalized during API design):

```text
GitHub OAuth login/callback/logout and current user
GitHub App connection, repository access and branch selection
POST   /sessions                 {repository, branch, model_id}
GET    /sessions
GET    /sessions/{id}
PATCH  /sessions/{id}             {title}
DELETE /sessions/{id}
POST   /sessions/{id}/runs        {instruction} -> 202 + run_id
GET    /runs/{id}
POST   /runs/{id}/cancel
GET    /runs/{id}/events          SSE, resume with Last-Event-ID
POST   /runs/{id}/questions/{question_id}/answer
GET    /sessions/{id}/diff        cumulative changes against base_sha
GET    /sessions/{id}/patch       downloadable Git-compatible patch
POST   /sessions/{id}/publish     explicit approved revision/destination
GET    /models
GET    /usage
```

Authorize every operation against session ownership and applicable GitHub permissions. Persist events before streaming. Event types include `run.status`, `assistant.delta`, `tool.started`, `tool.output`, `tool.completed`, `user.question`, `user.answered`, `run.finished` and publishing status. Stream user-facing text, not hidden reasoning. Reconnect and replay missed events in sequence without duplicate UI entries. Bound stored tool output and redact credentials.

Capture added (including untracked), modified and deleted files against the original base commit; exclude ignored generated files. Export a patch without changing the real Git index or pushing remotely. Distinguish cumulative session changes from changes not yet included in the last approved publication.

## 8. UI

Two main screens, plus authentication/connection flows:

- **Home:** GitHub repository selection/public URL input, branch and model selection, task composer and recent sessions.
- **Session:** sidebar to list, reopen, rename and delete owned sessions; conversation/activity timeline; collapsible tool output; changed-file list and read-only diff panel. Include repository/branch/model, run status, usage, Stop, ask-user interaction, Export patch, Create PR/Update PR approval and PR link. Publish all reviewed task changes in V1; per-file selection is deferred.

Disable new instructions during an active run. Restore history, pending questions and streaming after refresh. Explain idle restoration, quota exhaustion, crashes and publishing errors clearly. Follow-up messages remain available after a run ends, including after PR creation. Show change summaries and actual test results without claiming unperformed checks.

Use a clean, restrained engineering-workspace aesthetic. No fake activity, placeholder dashboards or simulated execution. Browser preview and a full editor/interactive terminal are deferred.

## 9. Implementation order and acceptance gates

Implement one milestone per request. Do not implement the next milestone until the user approves. These gates define development progress, not a mandatory end to a user's session.

| Milestone | Done when |
|---|---|
| 1. Minimal Pi agent | A TypeScript CLI uses the pinned SDK and one configurable model, streams activity, modifies/tests a trusted local fixture, retains in-process follow-up context, and supports cancellation. Active work has no wall-clock deadline. Local tools are development-only. Validate NVIDIA compatibility with a live configured model; scripted endpoint tests alone do not satisfy that check. |
| 2. Remote sandbox tools | Pi runs outside Docker; remote read/write/edit/grep/find/bash operations act only inside isolated workspaces, with cancellation, output limits and cleanup. |
| 3. Workspace persistence | Checkpoints, durable Pi history, 15-minute idle shutdown and container replacement preserve saved files and conversation without replaying interrupted commands. |
| 4. Sessions and runs | PostgreSQL migrations and APIs create sessions, run instructions, expose history and accept follow-ups; concurrent active runs are rejected. |
| 5. Durable execution | BullMQ workers, leases and atomic transitions handle duplicate delivery, cancellation, timeouts and crashes. Browser disconnection does not stop work. |
| 6. Model gateway and quotas | Protected model credentials, weekly/hourly token limits, concurrency caps and global provider throttling hold under concurrent requests. Active streams retain their slots through renewable fenced leases; compute time is informational, without elapsed-time quotas. |
| 7. GitHub identity and access | OAuth/App authorization, private task ownership, repository/branch selection and authorized cloning work; invalid access is rejected. |
| 8. Remaining agent tools | Web search, web fetch and durable ask-user interactions work, including answering after reconnect or idle sandbox shutdown. |
| 9. Review and publishing | Accurate diffs and patches include added/modified/deleted files; explicit approval publishes the reviewed revision to a new/existing PR, including permitted forks. No unapproved push occurs. |
| 10. Browser experience | Sidebar, chat, model selector, activity, diff and PR controls complete a real workflow. Persisted SSE replay restores ordered events and pending questions without duplicate UI entries. |

Phases 1–10 describe the original V1 sequence. The [engineering review and proposed follow-up roadmap](docs/engineering-review.md) gives the next reliability and usability gates. Evaluation tooling is tracked in [evals](evals/README.md). Public deployment remains deferred.

## 10. Out of scope

PostgreSQL/S3 is the default. Explicit development mode supports bearer identities
and trusted workspace aliases; GitHub mode disables both. Phase 5 uses a transactional run outbox,
Redis/BullMQ delivery and a separate worker with execution leases and fenced
checkpoint publication. Interrupted started runs are failed after confirmed cleanup;
they are not automatically replayed. Phase 7 implements GitHub App OAuth with
PKCE, encrypted refreshable credentials, hashed browser sessions and repository
access checks at selection, submission and worker start. A disposable importer
brokers read-only authenticated cloning; the coding sandbox stays offline and
credential-free. Real OAuth/private cloning need the user's App registration.
See [Phase 7 setup and boundaries](docs/phase-7.md).
Phase 6 adds a trusted gateway module in the worker via Pi's streaming hook,
PostgreSQL token/storage ledgers, informational compute telemetry and configurable concurrency/workspace
admission and owner-scoped `GET /usage`. See [Phase 6](docs/phase-6.md) for exact
reset, reservation, crash and legacy-development-CLI semantics. The deployment's
single configured model is currently the allowlist; additional models are not yet registered.
Phase 8 adds trusted `webSearch` (Brave), `webFetch` and `askUser` tools. A question
is published after checkpointing and sandbox cleanup; its run waits without compute.
An owner-authorized answer atomically creates a linked continuation run in the
same session. Identical retries return the same continuation; earlier commands
are not replayed. Web calls have separate request quotas and public-network
validation. See [Phase 8 behavior and setup](docs/phase-8.md).
Phase 9 adds immutable checkpoint-based reviews, binary patch export and explicit
approval hashes bound to a revision/destination. A separate durable publication
queue creates or fast-forwards task branches and creates/updates the session PR
through trusted GitHub APIs, including consented fork creation where permitted.
Later edits cannot enter an already approved artifact. See [Phase 9](docs/phase-9.md)
for permissions, recovery, bounds and account-specific verification.
Phase 10 adds a minimal Vite/React/TypeScript browser workspace with a session
sidebar, GitHub/development sign-in, repository and branch selection, persisted
SSE replay, collapsible tool activity, durable question answers, review/patch
export, revision-bound publishing approval and usage information. Fastify serves
the compiled frontend on the API origin; Vite proxies same-origin APIs in development.
Only the deployment's currently configured model is exposed; this phase does not
enable unverified additional models. See [Phase 10](docs/phase-10.md).
Existing Phase 3 filesystem sessions remain available through explicit local mode.

Multiple repositories in one session, general repository creation (except the approved publishing fork flow), browser tools, live previews, browser IDE, interactive terminal, per-file publishing selection, mid-run steering, cross-session memory/RAG, multi-agent orchestration, MCP tools, scheduled tasks, LSP, user-managed skills, billing, paid tiers, shared task visibility/teams and custom compaction. Add only after explicit approval.

## 11. Instructions for the implementation agent

Before each milestone, inspect existing code and Pi's pinned-version documentation. Explain the proposed design, files, interfaces, failure cases and tests; wait for approval before editing implementation code. Implement only the approved scope, reuse existing code, add meaningful tests, run them and report actual results. Do not silently change the stack, add features or replace Pi. Flag ambiguities and blockers instead of inventing requirements. End with changed files, test results, remaining limitations and a suggested commit message.

References: [Pi SDK](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/sdk.md), [Pi security](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/security.md), [Pi model configuration](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/models.md), [Claude Code architecture](https://code.claude.com/docs/en/how-claude-code-works).
