<!-- Documents trusted web tools, durable user questions, continuation semantics, setup and verification. -->
# Phase 8 — web tools and user interaction

API/worker agents now have three additional Pi tools: `webSearch`, `webFetch`
and `askUser`. The seven existing file/shell tools remain remote Docker tools.
The new tools run in trusted worker code; no network or provider credentials
are added to coding sandboxes. The direct development CLI retains its original
file/shell tool set.

## Setup

```powershell
npm ci --ignore-scripts
npm run infra:up
npm run setup:local
npm run api
# Another terminal:
npm run worker
```

Setup applies migration 005. API and worker startup require that migration.
To enable search, put your Brave Search API key in ignored `.env`:

```dotenv
ZUSE_BRAVE_SEARCH_API_KEY=<your Brave Search API key>
```

Restart the worker after changing it. The key is used only for the fixed Brave
endpoint and is not passed to Pi, API clients, Docker configuration or repository
files. Search fails clearly when the key is missing; `webFetch` and `askUser`
remain available. Provider errors are sanitized and unexpected echoed keys are
redacted from results. Register/manage the key through the
[Brave dashboard](https://api-dashboard.search.brave.com/documentation/guides/authentication).
No provider subscription or pricing tier is configured by this implementation.

## Web behavior and limits

`webSearch({query})` returns up to five titles, public URLs and short snippets.
It uses Brave's [web-search endpoint](https://api-dashboard.search.brave.com/api-reference/web/search/get).
Queries are limited to 600 characters and 75 words. Search results are data;
the agent must use `webFetch` to read a page rather than assuming a snippet is
the full source. The adapter can be replaced without changing sandbox tools.

`webFetch({url})` retrieves public HTML, text, Markdown, JSON or XML. HTML is
converted to plain text without running scripts. Scripts, styles, forms,
iframes and common navigation/footer content are omitted. Results include the
final URL, content type, bounded text and a truncation flag. PDF/image extraction,
JavaScript rendering, browser sessions and authenticated pages are unsupported.
Both tools label returned content as untrusted.

| Setting | Default |
|---|---:|
| `ZUSE_WEB_TIMEOUT_MS` | 10 seconds for the operation |
| `ZUSE_WEB_MAX_BYTES` | 2 MiB response body |
| `ZUSE_WEB_MAX_CHARS` | 12,000 extracted characters |
| `ZUSE_WEB_HOURLY_REQUESTS` | 60 calls per user in a rolling hour |
| `ZUSE_WEB_RUN_REQUESTS` | 12 calls per execution run |
| `ZUSE_WEB_GLOBAL_RPM` | 30 calls across the deployment in a rolling minute |

Calls reserve their request count before network access; failed calls count too.
Admission requires the worker's current lease, an unexpired run deadline and no
cancellation request. It uses the same short PostgreSQL admission lock across
workers. `/usage` now includes the owner's `webRequests` count and limit. These
request allowances are separate from model tokens. Confirm your Brave account's
actual limits and set deployment values accordingly.

Fetch permits HTTP/HTTPS on standard ports, without URL credentials. It blocks
private, loopback, metadata, reserved and special-purpose IP ranges, IPv4-mapped
private addresses, local/internal hostnames and configured infrastructure hosts.
Infrastructure hosts are derived from database, Redis, S3, public-origin and
model endpoint settings. Add more with comma-separated `ZUSE_WEB_BLOCKED_HOSTS`.
Aliases resolving to those infrastructure IPs are also blocked.

Every DNS answer must be public. The chosen address is pinned to the actual
connection while retaining the original Host/TLS hostname, preventing a second
DNS resolution from rebinding the connection. Every redirect repeats validation;
at most three redirects are followed, and HTTPS cannot downgrade to HTTP.
Requests forward no cookies, authorization headers or user-supplied headers.
Response bytes and headers are bounded; unexpected compressed responses are
rejected. Coding sandbox shell commands still cannot download dependencies.

## Durable questions

`askUser({question, options?})` accepts one question up to 2,000 characters and
up to three suggested options. It is for missing task decisions, not credentials.

The execution sequence is:

1. Save an internal question record under the current run lease.
2. Abort Pi's loop after the successful tool result. Later tools in that model
   response are recorded as skipped/aborted and do not execute.
3. Commit the native Pi history and workspace, then remove the sandbox.
4. Atomically mark the run `waiting_for_user`, publish the pending question and
   append its `user.question` event.

Only a successfully checkpointed and cleaned-up run publishes an answerable
question. A checkpoint failure keeps the old committed workspace authoritative,
fails the run and cancels the internal question. A worker crash before publication
follows normal interrupted-run recovery; no partial command is replayed.

Once published, questions survive API/worker restarts and browser disconnection.
Compute is released immediately rather than waiting for the idle timer. Waiting
does not consume active-run capacity, so the user may work in another session.
Saved questions and checkpoints still count toward normal storage/workspace limits.

| API | Behavior |
|---|---|
| `GET /sessions/:id/questions` | Owner's recent pending/answered/cancelled questions |
| `POST /questions/:id/answer` with `{ "answer": "..." }` | Queue a linked continuation; return `202 { "run_id": "..." }` |
| `POST /runs/:id/cancel` | Cancel a waiting run and its question |

Answers may be free text up to 8,000 characters; suggested options do not restrict
the answer. Normal cookie/Origin or development-token authentication applies.
The owner and, for GitHub sessions, current repository access are checked. The
answer transaction locks the session/run/question, verifies the checkpoint,
checks active-run/token allowance, saves the answer and inserts a continuation
run plus outbox entry. All changes commit together. If allowance is insufficient,
the question remains pending.

Submitting the identical answer again returns the existing continuation run.
A different second answer gets 409. The previous run becomes `continued`, and
the new run has `continuation_of` pointing to it. The chat/session stays the same.
The worker restores the saved native context and sends the question/answer as a
new user message. This starts new agent work; it does not replay prior commands.

While a question is pending, ordinary new instructions and session deletion
return 409. Answer it or cancel the waiting run first. A cancelled question cannot
be answered. A continuation can ask another question, creating another linked run.
Run statuses describe execution state, not a hard end to a user's chat or task.

## Main files and checks

- `src/web/http.ts`: address policy, DNS pinning, redirects and bounded transport.
- `src/web/service.ts`, `config.ts`, `admission.ts`: extraction, Brave adapter, settings and request accounting.
- `src/tools/trusted.ts`: explicit Pi tool schemas and worker adapters.
- `src/interactions/questions.ts`: durable question preparation, owner reads and atomic answers.
- `src/agent.ts`, `src/sessions/session.ts`: trusted tool registration and pause boundary.
- `src/jobs/runs.ts`, `worker.ts`: waiting-state publication, cleanup and interrupted-question reconciliation.
- `src/api/app.ts`, `service.ts`: question/answer HTTP endpoints.
- `migrations/005_agent_tools.sql`: question records, continuation links and web request ledger.

```powershell
npm run build
npm test
npm run test:api
npm run test:docker
# Optional: one live page fetch; also searches Brave when a key is configured.
npm run test:web:live
```

Tests use actual Pi tool calls and real local PostgreSQL/S3/Redis/Docker, with
scripted model and Brave responses. They check tools after `askUser` are skipped,
previous edits survive, questions persist after worker/API replacement, duplicate
answers queue one continuation, cancellation and ownership hold, quotas are atomic,
and failed checkpoints never publish an answerable question. Web tests cover IP
encodings, private/mixed DNS answers, control-plane aliases, rebinding, redirects,
actual pinned HTTP connections, byte limits, extraction and secret-safe errors.

The live public HTTPS extraction test passed. Live Brave verification skips until
your key is configured; run the optional command after adding it. No UI or
publishing features are added in this phase.

A live task using the configured NVIDIA model also passed: it called `webFetch`,
saved an `askUser` question, entered `waiting_for_user`, and completed a linked
continuation after the answer "Blue". It used 6,380 reported tokens and no file
or shell tools. The verification worker stopped afterward.
