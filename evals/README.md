# Zuse evals — first end-to-end harness

Requires Node 22.13+, Git, and Docker for normal grading. No npm dependencies. Run from `evals/`.

```sh
npm run eval -- --local-demo --mode=demo-good
npm run eval -- --local-demo --mode=demo-bad
npm run eval -- --local-demo --mode=demo-regression
```

These simulate an agent, not an LLM. The last two intentionally exit 1. Local mode executes trusted demo code on the host and is disabled for real agent mode. To exercise the Docker grader, run `docker pull node:22-bookworm-slim` then `npm run eval -- --mode=demo-good`. Use a local Docker daemon with access to bind-mounted paths. Pin the image digest for reproducible experiments.

## Add Zuse

`agent.ts` exposes `runAgent`. Either replace its `zuse` branch with calls to your existing agent service, or implement a trusted executable adapter. It receives JSON on stdin:

```json
{"instruction":"Fix divide...","workspace":"/absolute/path/to/agent-copy","timeoutMs":120000}
```

The workspace is a fresh Git repo. For a cloud runner, import its source into a fresh remote sandbox, execute the task, wait for completion, and export a patch relative to the initial state (including new files). The adapter should write only this JSON to stdout (logs to stderr):

```json
{"patch":"<actual git diff>","inputTokens":1000,"outputTokens":200,"costUsd":0.01}
```

Usage fields are optional; omit unknown values. Set `ZUSE_ADAPTER` to an executable and optionally `ZUSE_ADAPTER_ARGS` to a JSON array of arguments, then run `npm run eval -- --mode=zuse`. Example PowerShell: `$env:ZUSE_ADAPTER = 'node'; $env:ZUSE_ADAPTER_ARGS = '["/absolute/path/to/zuse-adapter.mjs"]'`. The actual Zuse adapter is not supplied because its service interface was unavailable. Ensure remote jobs are cancelled/cleaned up on timeout; terminating the local adapter does not cancel a remote job automatically. Do not publish a PR during evaluation.

## Add another task

Copy `tasks/bug-fix-001/` to a new task directory; change `task.json` (unique ID, instruction, agent timeout), the starting `fixture/`, and both hidden test files. The target must fail on the clean fixture, while regression tests must pass. The runner discovers task directories automatically. Demo modes are specific to the calculator fixture; use a real adapter for new tasks.

## Read a report

Every invocation saves a unique JSON report in `results/` with baseline/final test output, patch, agent and total elapsed time, optional usage/cost, pass/fail/error, and aggregate metrics. The three bundled reports are actual local demo runs. Docker execution has not been verified here. `error` denotes a harness/adapter exception, including an adapter timeout; future versions should distinguish agent timeout, invalid patch and infrastructure failure. `successRate` includes all attempted tasks; `gradedSuccessRate` excludes errors.

## Scope

This is a teaching harness for small JavaScript fixtures. It has read-only source/test mounts, disabled networking and Docker resource limits, but is not a hardened adversarial grader: submitted code executes in the same container as the test code and could attempt to interfere with the test process. Keep the tests out of the agent workspace, avoid mounting secrets, and harden the grader before evaluating untrusted agents. For full repositories add per-task images, dependency setup, immutable commit identifiers, robust test reports and more detailed run configuration metadata. No Langfuse yet.
