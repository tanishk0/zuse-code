<!-- Explains GitHub App registration, OAuth, repository import, ownership guarantees and Phase 7 verification. -->
# Phase 7 — GitHub identity and repository access

The backend now supports GitHub App OAuth login, installation/repository/branch
discovery, private or public repository sessions, and an independent Git clone
per session. The browser UI is implemented in [Phase 10](phase-10.md). Publishing is implemented in
[Phase 9](phase-9.md), which requires additional App write permissions.

## Register your GitHub App

You have not registered the App yet. The implementation and local tests work
without it, but real login and private cloning require these steps:

1. In GitHub **Settings → Developer settings → GitHub Apps → New GitHub App**,
   create an App for Zuse Code. This is a GitHub App, not a separate OAuth App.
2. Set the homepage to `http://127.0.0.1:3001` for local development and the
   authorization callback to `http://127.0.0.1:3001/auth/github/callback`.
   Use the exact same hostname throughout. Enable expiring user access tokens;
   the login flow also requests `offline_access`. Webhooks are not needed yet.
3. Grant **Repository permissions → Contents: Read-only**. Metadata read access
   is automatic. No email, organization-membership or write permissions are
   needed for this phase. Choose installation on any account if you want other
   users/organizations to install it. For private issue selection also grant
   **Issues → Read-only** and approve the change on existing installations.
   After loading branches, choose an open issue and select **Fix with Zuse**.
   The first task includes the issue description and up to ten comments as
   untrusted context. The editable PR description includes `Fixes #number`.
4. Record the App ID and client ID, generate a client secret, and generate/download
   an App private key. Keep the PEM outside the repository. Never paste secrets
   into code or Git. PEM files are also ignored as a precaution.
5. Install the App on your account or organization and select the repositories
   you want to grant it. Organization approval and SSO policies still apply.

Set these values in your ignored `.env`:

```dotenv
ZUSE_AUTH_MODE=github
ZUSE_PUBLIC_ORIGIN=http://127.0.0.1:3001
ZUSE_GITHUB_APP_ID=<numeric App ID>
ZUSE_GITHUB_CLIENT_ID=<App client ID>
ZUSE_GITHUB_CLIENT_SECRET=<App client secret>
ZUSE_GITHUB_PRIVATE_KEY_FILE=C:/Users/tanis/.secrets/zuse-code.private-key.pem
```

`npm run setup:local` generates `ZUSE_TOKEN_ENCRYPTION_KEY` privately if missing.
Keep that key stable and backed up: it encrypts saved GitHub access/refresh tokens.
Losing it requires reauthorization; key rotation tooling is not implemented yet.
The API and worker need the same GitHub settings and encryption key.

```powershell
npm run infra:up
npm run setup:local
npm run sandbox:build
npm run api
# Another terminal:
npm run worker
```

Open `http://127.0.0.1:3001/auth/github/login` in a browser. After authorization,
the callback sets an HTTP-only cookie and redirects to the workspace at `/`.
`/auth/me` returns the signed-in user's ID and GitHub identity. Install the App separately through
its GitHub App page if your installations list is empty.

For deployment use an HTTPS `ZUSE_PUBLIC_ORIGIN`, register its callback with
GitHub, and use `NODE_ENV=production`. Production rejects development auth.
GitHub mode ignores the development bearer token and exposes no host workspace
aliases. Default local development mode remains available until App setup is done;
GitHub endpoints then report that the integration is not configured.

Official setup/auth references: [registering an App](https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/registering-a-github-app),
[user authorization and PKCE](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app),
[token refresh](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/refreshing-user-access-tokens).

## API workflow before the UI

| Endpoint | Purpose |
|---|---|
| `GET /auth/github/login` | Start OAuth with one-use state and PKCE |
| `GET /auth/github/callback` | Finish OAuth and establish a local browser session |
| `GET /auth/me` | Current local/GitHub identity |
| `POST /auth/logout` | Revoke the current browser session |
| `GET /github/installations?page=1` | User-accessible installations of this App |
| `GET /github/installations/:id/repositories?page=1` | Repositories accessible to both the user and installation |
| `GET /github/branches?fullName=owner%2Frepo&installationId=123&page=1` | Authorized branch selection |
| `POST /sessions` | Create a repository session and initial checkpoint |

List endpoints use 100 items per page and return `nextPage`. Pages are bounded
to 100. Repository authorization scans those bounded pages and fails closed if
the repository is not found. Very large installations may need a different
lookup strategy later.

From the browser console on `/auth/me`, same-origin requests use the session
cookie automatically. For example:

```javascript
await (await fetch('/github/installations')).json()
await (await fetch('/github/installations/123/repositories')).json()
await (await fetch('/sessions', {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({
    title: 'My first GitHub task',
    repository: { fullName: 'your-name/your-repo', installationId: 123, branch: 'main' }
  })
})).json()
```

Replace the repository, installation and branch with actual discovered values.
For someone else's public repository, `installationId` can be omitted; the
import then uses anonymous public access. Private repositories require a selected
installation and the user's current read permission. Arbitrary clone URLs,
protocols, credentials in URLs and malformed Git refs are rejected.

Existing run/history/cancel/delete endpoints remain owner-scoped. Mutating
cookie-authenticated requests require an Origin matching `ZUSE_PUBLIC_ORIGIN`;
the browser supplies this. Requests cannot mix repository and development
workspace inputs.

## Execution and credential boundaries

Login uses a ten-minute, single-use state bound to a browser cookie and a PKCE
verifier. PostgreSQL stores only hashes of browser session tokens; sessions expire
after seven days and logout revokes the current one. HTTPS uses Secure `__Host-`
cookies, HttpOnly and SameSite=Lax. Access/refresh tokens use AES-256-GCM with
owner-bound authenticated data. Refresh is serialized per account, so concurrent
requests do not reuse a rotated refresh token.

Private clone authorization intersects the user's repository list with the App
installation. An App JWT then requests a one-repository, Contents read-only
installation token. No write token is issued. The database records repository
ID, canonical name, installation ID, selected base branch/SHA and a dedicated
`zuse/<session-id>` task branch. Tokens are never stored in session metadata.

```text
OAuth cookie → API authorization → temporary Git importer → archive
                                                          ↓
                                 network-disabled coding sandbox → S3 checkpoint
```

The temporary importer uses the same hardened image with a network connection
only for Git's HTTPS fetch from `github.com`. It clones without checking out files,
disables redirects, credential helpers, global config, hooks and automatic Git
maintenance, and passes authentication through stdin into a short-lived Git
process environment. Tokens are not Docker configuration, command arguments,
files, remotes or logs. Core dumps are disabled. Repository code is not executed.
Networking is disconnected before checkout. The selected SHA must still match
the branch fetched; a moving branch causes an import failure and reselection.

The archive retains `.git`, a clean task branch and a disabled push URL. The
importer is removed before the actual coding sandbox is provisioned. Coding
sandboxes receive neither GitHub credentials nor network access. Importers also
expire and auto-remove after three minutes if the API crashes. Containers retain
existing 512 MiB RAM, 1 CPU, PID and 256 MiB workspace limits. The Git object
database plus checked-out files must fit that workspace. Submodules and Git LFS
payloads are not downloaded; large repositories may exceed this MVP's limits.

Access is rechecked before each new instruction is submitted and again before
worker execution. If access is revoked while work is queued, the run fails before
restoring a sandbox or calling the model. A run that has already started operates
on its previously authorized local copy; permission changes are checked at the
next instruction, not continuously during local tool calls. Previously saved
owner-private chats/checkpoints are retained. Logout does not cancel background
work or revoke the entire GitHub grant; that grant can be revoked in GitHub.

Initial provisioning is still synchronous in the API. An API crash can leave an
initializing session requiring operator cleanup even though its importer expires.
Moving provisioning into durable jobs and the public-isolation gate remain later
deployment work. No pushes, forks, PRs or webhooks are implemented in this phase.

## Files and verification

- `src/github/auth.ts`, `crypto.ts`, `config.ts`, `client.ts`, `runtime.ts`: OAuth, sessions, encrypted credentials and trusted clients.
- `src/github/repositories.ts`: repository identity, installation/user permission intersection and branch selection.
- `src/github/checkout.ts`, `docker/sandbox/github-import.ts`: credential-isolated Git import.
- `migrations/004_github.sql`: identities, login/session records and repository provenance.
- `src/api/`, `src/db/repository.ts`, `src/jobs/worker.ts`: HTTP integration, session creation and execution-time rechecks.
- `test/github.test.ts`, `test/integration/github.test.ts`: crypto/ref validation, login replay, refresh, CSRF, private access, independent owner sessions and revoked queued work.

```powershell
npm run build
npm test
npm run test:api
npm run test:docker
# Optional: contacts GitHub anonymously and clones a small public repository.
npm run test:github:live
```

Integration tests use scripted GitHub responses with real local infrastructure.
The live public import of `octocat/Hello-World` also passed and verified its
selected revision, task branch, disabled push URL and offline restored workspace.
Real OAuth and authenticated private cloning remain to be verified after you
register and configure your App; the scripted tests do not substitute for that
account-specific verification. No credentials were invented or registered for you.
