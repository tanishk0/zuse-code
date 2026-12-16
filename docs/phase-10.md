<!-- Explains the browser workspace, same-origin startup, approval boundaries and real workflow verification. -->
# Phase 10 — browser workspace

Zuse now has a minimal Vite + React + TypeScript interface: a session sidebar,
task composer, chat timeline, collapsible tool results and inline review.
Surfaces use muted dark colors, thin separators and small corner radii. There is
no editor, preview browser, interactive terminal, billing or new agent framework.

## Run the complete workspace

```powershell
npm ci --ignore-scripts
npm run infra:up
npm run setup:local
npm run sandbox:build
npm run build
npm run api
# Separate terminal:
npm run worker
```

Open **http://127.0.0.1:3001**. The API serves the built assets from `web/dist`;
rebuild after frontend changes. There are no new database migrations for Phase 10.
The worker continues independently of the browser and API connections.

Development mode asks for the existing local `ZUSE_API_TOKEN` in `.env`. Paste it
into the password field; it is stored only in the tab's `sessionStorage`, never
in a URL, build asset or committed config. Signing out clears it. This mode offers
the trusted development workspace aliases. GitHub mode offers OAuth and uses the
existing HTTP-only session cookie instead; repository and publishing permissions
are enforced by the backend. Expired authentication returns to sign-in.
In GitHub mode the client discards any old development bearer token before
checking the session cookie. Existing sessions open the workspace directly.
The login endpoint redirects to `ZUSE_PUBLIC_ORIGIN` before starting OAuth so
the state cookie and callback use the same host. If a callback reports invalid
login state, restart at `/auth/github/login` in the same browser; the state cookie
expires after ten minutes, and completed callback URLs cannot be reused.
Authentication is checked again on focus/history restoration, and a visible
sign-in page checks every three seconds for a session established in another tab.
Transient network failures do not discard an already authenticated workspace.

For hot reload, start the API/worker and run `npm run ui`. Open
**http://127.0.0.1:5173**. Vite proxies the product endpoints to port 3001, preserving
the browser Origin header. Optional shell variable `ZUSE_DEV_API_ORIGIN` changes
the proxy target. Never put credentials in a `VITE_*` variable.

For GitHub login through Vite, use `ZUSE_PUBLIC_ORIGIN=http://127.0.0.1:5173` and
register `http://127.0.0.1:5173/auth/github/callback` on the App; restart the API
and worker. Use the same hostname throughout. For the built UI, keep the origin
and callback at port 3001 instead. [App setup](phase-7.md) and
[publishing permissions](phase-9.md) still apply. Connect GitHub opens the App's
installation page in the same tab. Return to Zuse after granting repository access;
the connection list refreshes when the page regains focus or is restored from browser history.

## Available interactions

- Create a session from an authorized installation/repository/branch or a public
  GitHub repository name/URL. Development mode uses workspace aliases. Each
  session retains its independent workspace and conversation.
- Reopen, rename or explicitly delete sessions. Deletion requires confirmation;
  active runs and publications are rejected by the existing backend rules.
- Read streaming assistant text and expand individual tool results. New
  instructions are disabled during queued/running work and pending questions.
  Stop remains available. Follow-ups stay available after runs and PR creation.
- Answer saved agent questions with an option or free text. Refreshing does not
  lose the question, replay tools or restart the run.
- **Review** and **Create PR** reuse the current checkpoint's saved review or
  build one on demand. Inspect changed files, unified diffs,
  saved agent summary and recorded shell evidence. Export the complete patch.
  Generating a review does not run tests. Preview truncation is clearly shown.
- Ask Zuse for a pull request or open the draft directly from the session header.
  Edit the title and description, inspect its revision, repository, task branch, expected
  head, base and description, then explicitly approve. A new fork needs separate
  checkbox consent. Failed publications retain their exact approval for a bounded
  retry. Later edits never silently enter an already approved publication.
- Inspect hourly/weekly token allowance, reset times and saved storage. Quota
  errors preserve the unsent instruction for retry. Only the deployment's actual
  configured model appears; additional models remain a backend follow-up.

The review stays in the conversation at all widths. On small screens the sidebar
opens from a menu. Dialogs use native focus management, forms have labels, destructive
actions require confirmation, and reduced-motion preferences disable animation.
Markdown never renders raw HTML or automatically loads remote images.

## Files and data flow

| File | Responsibility |
|---|---|
| `web/src/App.tsx` | Authentication, navigation, session management, usage |
| `web/src/NewSession.tsx` | Authorized source, branch and model selection |
| `web/src/useSession.ts` | Saved activity loading, status polling, SSE reconnect |
| `web/src/SessionView.tsx` | Chat submission, questions, cancellation, review layout |
| `web/src/Timeline.tsx` | Ordered text and correlated tool results |
| `web/src/ReviewPanel.tsx` | Saved diff, evidence, patch download, approval and PR outcomes |
| `web/src/api.ts`, `types.ts` | Public contracts, same-origin requests and de-duplication |
| `web/src/style.css`, `workspace.css`, `icons.tsx` | Local styles, responsive layouts and icons |
| `web/src/main.tsx`, `web/index.html` | Browser entry point |
| `web/vite.config.ts`, `web/tsconfig.json` | Frontend build, proxy and TypeScript settings |
| `src/api/stream.ts` | Authenticated persisted SSE replay and connection lifecycle |
| `src/api/frontend.ts` | Built assets and fixed SPA entry routes with CSP |
| `src/api/app.ts` | Login return path, public auth-mode discovery and stream negotiation |
| `src/api/server.ts` | Attaches the built frontend to the API process |
| `src/db/repository.ts` | Returns the latest 100 runs in conversation order |
| `test/stream.test.ts` | Real HTTP replay, ownership, validation and shutdown |
| `test/ui/workspace.spec.ts` | Deterministic browser contract/approval/mobile checks |
| `test/ui/server.ts`, `live.spec.ts`, `run-live.ts` | Isolated real-backend browser workflow |
| `playwright.config.ts` | Browser test server lifecycle and failure artifacts |

`GET /runs/:id/events` keeps JSON compatibility. With `Accept: text/event-stream`
it streams persisted events as SSE with sequence IDs. A browser fetch reader
supports both cookie authentication and local development bearer authentication.
Reconnect resumes from its last sequence; duplicate sequences are discarded.
`Last-Event-ID` is also supported for other clients. Connections last at most 55
seconds, are capped at five per owner, and close during API shutdown. Status,
pending questions and publications are polled separately. Reconnecting never
submits an instruction or replays a tool call. The timeline opens on the latest
20 turns. Scroll toward the top or select **Load earlier messages** to fetch
another 20. The API accepts `GET /sessions/:id/runs?before=<run UUID>&limit=20`
and returns turns in chronological order. The cursor is exclusive and the limit
defaults to 100. Pi's saved memory is independent of the displayed pages.

## Verify

```powershell
npm run build
npm test
npx playwright install chromium
npm run test:ui
# Requires Compose services and the built sandbox image:
npm run test:ui:live
npm run test:api
```

Browser contract tests exercise repository selection, duplicate event replay,
refresh, stopping, durable questions, patch export, fork consent, explicit approval,
usage, rename/delete, mobile layout, invalid credentials, quota errors and denied
GitHub permissions. The separate real-backend browser test uses a temporary
PostgreSQL schema, S3 bucket, Redis queue and actual Docker tools. Its scripted
model writes a file, runs a test, asks a question, continues after refresh, exports
the saved patch and stops a follow-up. Test data is removed before the fixture's
health endpoint disappears. No real provider calls or GitHub mutations are made.

Account-specific OAuth/private repository/publishing verification still needs a
registered GitHub App. This UI does not change the sandbox's current offline
network policy, public-deployment isolation gate or the deferred deployment scope.
