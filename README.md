# Zuse Code

Phase 1: a minimal TypeScript coding agent powered by Pi SDK **1.8.0**.
Pi owns the model/tool loop and conversation. Zuse selects the endpoint and tools,
maps activity to product events, and handles cancellation and a run deadline.

## Run

Requires Node.js 22.19+ and Bash (Git for Windows provides Bash on Windows).

```powershell
npm ci --ignore-scripts
Copy-Item .env.example .env
```

Set `ZUSE_API_KEY` and `ZUSE_MODEL` in `.env`. Select a tool-capable model from
your NVIDIA account; check its context/output limits before changing the defaults.
The endpoint uses Pi's OpenAI-compatible provider. NVIDIA compatibility must be
verified against the selected model with a live run; no model ID is hard-coded.

```powershell
npm run dev -- --help
npm run dev
npm run dev -- --workspace examples/fixture --prompt "Read sum.mjs and its test. Fix the addition bug without editing tests. Run node --test sum.test.mjs and report the result."
```

Without `--prompt`, type follow-up messages in the same conversation. `/exit`
quits. Ctrl+C cancels an active run; at the prompt it exits. Failed one-shot runs
return a nonzero exit code. The default two-minute deadline is configurable.

The fixture intentionally starts with a failing test. The agent will modify it;
copy it to a disposable directory if you want to repeat the exercise unchanged.

## How this phase works

`CLI → Pi AgentSession → model → Pi tools → model → final response`

- `src/config.ts`: validated endpoint, credentials and limits.
- `src/agent.ts`: explicit Pi session configuration and run lifecycle.
- `src/events.ts`: assistant text and tool activity; thinking is excluded.
- `src/cli.ts`: terminal input, output and interrupt handling.

Tools: read, write, edit, bash, grep, find and ls. Tool partial results are exposed
by the adapter; the CLI prints final tool output to avoid duplicated cumulative
chunks. Tool errors are visible to Pi so it can correct them. A completed run
means the loop ended, not that tests passed or the task was solved.

This phase uses an **in-memory conversation**, retained for follow-ups until the
process exits. Durable persistence comes in Phase 3. No project/global extensions,
skills, prompt templates or project configuration are auto-loaded. Model prices
are unconfigured; zero placeholder prices are not estimates of billed usage.

**Local trusted development only:** tools execute with this process's filesystem,
network and environment permissions. The workspace directory is a starting path,
not an isolation boundary. Shell commands can access environment credentials;
use a disposable fixture and a development key. Docker isolation and credential
separation are later phases. Credential redaction is best effort, not a sandbox.

## Verify

```powershell
npm run typecheck
npm test
npm run build
```

Integration tests use a local scripted OpenAI-compatible HTTP server and the real
Pi SDK/tools. They validate tool execution, follow-up context, provider failures,
cancellation and deadlines without spending provider tokens. They do not prove
that a specific NVIDIA model follows instructions or supports tool calls.

The later architecture keeps Pi in a trusted backend worker and supplies remote
tool operations for Docker. No Docker, API server, database, queue, GitHub, web
tools or frontend is implemented in this phase.

Current dependency check: npm reports two moderate transitive advisories through
`standardwebhooks` / `@stablelib/ed25519`; `npm audit fix --ignore-scripts` did not
resolve them. Review before deployment; this prototype does not use webhooks.
