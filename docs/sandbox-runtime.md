# Sandbox runtime

## Shell sessions

`exec_command` reuses Bash by default. It starts in `/workspace` and retains
the working directory, variables, exports, functions, options and previous
exit status between commands. For example, after `cd web && export PORT=5174`,
the next command runs in `/workspace/web` with that port. File tools still
resolve relative paths from `/workspace`.

A finished command returns its exit code. A running command returns a session
ID and keeps running. A new command while Bash is busy uses another available
shell. Once the original command finishes and you collect its exit code,
the original shell has priority again. The default wait is 10 seconds and
the maximum wait per call is 60 seconds.

Use `isolated: true` for a one-off command at the workspace root, for example
`exec_command({ cmd: "npm run dev", isolated: true, yield_time_ms: 1000 })`.
Use `tty: true` for a separate terminal program. Both leave the default
shell available for other work.

Use `write_stdin({ session_id: 123, chars: "" })` to poll for new output
or pass input such as `"yes\n"`. The default wait is one second. Send
`"\u0003"` alone to terminate that session or `"\u0004"` for EOF.
Each response keeps the last 16,000 characters of new output. Poll to
collect the final exit code and release the slot. Up to three sessions
can remain open. Use a foreground command without `&` to keep a server
running. Cancelling a shell tool or hitting its deadline closes only the
affected terminal. Other terminals and the preview stay available while
the run continues. Reinstalling dependencies stops shell sessions and the preview.

Shell state lives in the Bash process. Exiting or replacing Bash, stopping
the session, sending pipe EOF, or changing the proxy configuration can end it.
A cold restore recovers checkpointed files and conversation and starts the
next shell at the workspace root. Verify unfinished commands before retrying.

## Worker sandbox lifecycle

Successful runs, clarification pauses and model timeouts with a healthy checkpoint freeze managed
processes and suspend proxy access between instructions. A follow-up
on the same worker can resume them when the checkpoint still matches.
Maintenance runs about every 30 seconds and keeps at most two idle containers
warm per execution host after each sweep. After 10 idle minutes the worker
stops the container. The next instruction restores source from its checkpoint.
After 24 hours the container is removed. The session's Docker dependency volume
expires after seven idle days. A checkpoint mismatch, failure, cancellation or
change to root npm inputs without a successful reinstall invalidates reuse.
Shutdown stops idle containers. A different worker can restore files but
cannot inherit running processes. Idle cleanup requires a running worker.
Docker volume usage is separate from the object storage quota.

The worker checks its PostgreSQL execution lease every 500 ms. Temporary
database failures can recover within the last confirmed lease (30 seconds by
default). A rejected renewal, lost session lock or expired lease stops work.
Look for the run ID in worker logs for the renewal error and recovery status.
Each Docker host needs a distinct, stable `ZUSE_EXECUTION_HOST`. A replacement
worker on that host must be able to reach the same Docker daemon to clean up
interrupted sessions. File checkpoints travel across workers. Live shell and
browser processes stay local to the worker that started them.

For optional binary downloads set `ZUSE_ASSET_HOSTS` on the worker to
comma-separated exact hostnames. The metered `downloadAsset` tool accepts
public HTTPS on those hosts, checks each redirect and creates a new file
in the workspace root.

## Workspace network policy

Set `ZUSE_SANDBOX_NETWORK` on the worker and restart it to change policy.
The default `developer` mode permits package metadata and tarball downloads
from `registry.npmjs.org`. Set `ZUSE_SANDBOX_HTTPS_HOSTS` to add exact
comma-separated hostnames. Use `custom` for just those hostnames or `offline`
to disable both shell and managed installer downloads. The Docker network
remains disabled in all modes. For example, add `pypi.org,files.pythonhosted.org` and run
`python3 -m venv /tmp/venv && /tmp/venv/bin/pip install six`.
See `.env.example` for other registry hosts. Prefer `installDependencies` for npm.

Shell sessions share a loopback HTTPS proxy and temporary certificate. It terminates
TLS locally for approved hosts on port 443. The worker fetches the URL over
verified HTTPS during the active run, even between polls. Only GET and HEAD are supported
(HEAD uses a GET with the body discarded). The worker checks each redirect and
DNS result and forwards no client headers or body. Authenticated registries,
uploads and tools that ignore proxy settings are unsupported.
The per-run budget covers both shell requests and managed installs. Defaults are
5,000 requests (`ZUSE_PACKAGE_RUN_REQUESTS`), 250 MiB per response
(`ZUSE_PACKAGE_MAX_MIB`) and 2 GiB total (`ZUSE_PACKAGE_RUN_MIB`).
Responses stream in chunks. Failed attempts and delivered bytes count.
These limits cover every approved proxy host, including documentation sites.
Worker web search, fetch and asset tools share a separate 30 requests per run
and 2 MiB per response by default. Only approve trusted hosts. Any code
in the sandbox can send data in URL paths or queries to those hosts.
The managed installer restricts its downloads to npm even if shells can reach
additional hosts. Worker web tools have a separate policy. Treat dependency
names and paths as externally visible. Avoid placing secrets in the workspace.

## Browser previews

`browser_open` opens a local URL in headless Chromium inside the coding sandbox.
If a shell is already serving the app, omit the command to connect to it.
If the connection is refused, the commandless preview starts a static server on
that port. For static files, use `http://127.0.0.1:8080/` and omit the command.
For Vite, use `npm run dev -- --host 127.0.0.1 --port 5173` with the matching URL.
Only local HTTP previews are supported. No host port is published.

For plain root `npm run dev`, `npm run preview`, `npm run start` and `npm start`,
the worker checks whether the script starts with a declared package executable
such as `next` or `vite`. If that executable is missing, the managed installer
runs before Chromium starts, using `npm ci` when a lockfile exists. Active
shell sessions block this automatic install so they are never silently closed.
Use `installDependencies` explicitly for custom shell commands, stale packages
or lockfile changes. Static previews skip provisioning.

Use `browser_snapshot` to get element references, then `browser_interact` to click,
fill, press keys or scroll. `browser_console` reports recent messages and page errors.
`browser_screenshot` sends a 1024 × 720 JPEG to the vision model on the next turn.
Saved transcripts keep the text summary only. Checkpoints pause and resume the
preview. File edits and ordinary commands preserve the page. Hot reload depends on the development server.
Harbor evals share the six file tools and the production `exec_command` and
`write_stdin` shell sessions. Harbor supplies the task image and network policy.

The adapter exposes partial tool output. Tool failures go back to Pi for correction.
A completed run means execution ended; it does not guarantee a solved task.

## Sandbox limits

| Resource | Limit |
|---|---|
| CPU | 2 CPUs for coding and npm, 1 for import/review |
| RAM / RAM+swap | 4 GiB for coding and npm, 2 GiB per import or review container. Swap disabled |
| Processes | 256 |
| Writable workspace | 1 GiB coding and GitHub import, 1.5 GiB review |
| Dependencies / Next build cache | Session dependency volume and container-local Next cache |
| Temporary files | 1 GiB for coding and npm, 128 MiB for import/review |
| Tool duration | Browser calls default to 35 seconds. Shell calls yield after a bounded wait and support Stop. |
| Run duration | No active-run deadline or hourly/daily compute-time quota |
| Tool transport output | 2 MiB per call |
| Imported source and review input | 16 MiB/file, 512 MiB total, 50,000 entries including directories |
| Checkpoints | 1,152 MiB TAR, 1,280 MiB stored object, 10 GiB saved storage per user by default |
| Review output | 16 MiB of new blobs, 64 MiB total artifact |

Tmpfs usage counts toward container memory. The root filesystem is read-only;
tools run as UID 1000 with all capabilities dropped and no new privileges. No host
bind mounts, Docker socket, ports or credentials are passed to the container.
Workspace import excludes `.git`, `node_modules`, `.next`, `.zuse`, `.ssh`, `.aws`, `.codex`,
`.agents` and `.env*`; symlinks and nonregular entries are rejected. This is not a
general secret scanner: choose an input directory containing only intended files.

The agent's `installDependencies` tool installs public npm dependencies directly
in the session's `/workspace/node_modules` volume. It validates the root manifest
and lockfile, downloads packages with scripts disabled, closes the registry proxy
and runs lifecycle rebuilds offline. Matching npm inputs and installed packages
skip both installation and rebuild. Use `force: true` to repair a damaged tree.
Plain shell commands such as `npm install is-number` use the active proxy and
can run package scripts with access to approved hosts. Prefer the managed tool
for existing projects. Existing
lockfiles use `npm ci`; `updateLockfile: true` uses `npm install` while retaining
existing version pins where possible. `legacyPeerDeps: true` is available when a
project requires it. This currently supports a single root npm project; private
registries, arbitrary URL/Git/file dependencies and npm workspaces are rejected.

The image includes Node.js, Python 3, C/C++ (GCC), OpenJDK 21, Go, Rust with
Cargo, the .NET 10 SDK, Bash, Git, ripgrep, fd and Make.
`node_modules` and `.next` are excluded from checkpoint saves/restores; source,
lockfiles and conversation remain durable. After a restore, check for cached dependencies before provisioning from the saved lockfile.
Offline mode blocks uncached registry requests. Repeated
identical tool failures stop with an explicit recoverable error after three attempts;
successful repeated reads and checks are allowed.
These remain local development boundaries, not a claim of public multi-tenant safety.
Docker hardening and the spec's public-release isolation gate still apply.

Automatic Pi extension, skill and configuration discovery stays disabled.
Zuse reads bounded project guidance as described under [Context engineering](context-engineering.md).
Docker conversations are persisted. Model prices are not configured;
zero placeholder prices do not represent billed costs.
