# Hosting Zuse for recruiters

This is a deployment plan for real GitHub repositories. The current build is for private development. The remote executor and [public release checks](engineering-review.md#security-and-public-release) are still outstanding.

## Where each part runs

| Component | Suggested location | Reason |
| --- | --- | --- |
| React, Fastify, GitHub OAuth | One HTTPS origin on a small Linux VM | [Fastify already serves the built UI](../src/api/frontend.ts), including chat links. The browser uses same-origin cookies and event streams. |
| Agent and publishing workers | Separate supervised processes from the API on that VM | [The worker entry point](../src/jobs/main.ts) starts both queue consumers. Keep these running between visits. |
| PostgreSQL, Redis and S3-compatible checkpoint storage | Private services with persistent volumes and backups | Sessions, leases, queues and private Git bundles need to survive executor shutdown. Replace the local Compose passwords. |
| Repository work | Disposable [Vercel Sandboxes](https://vercel.com/docs/sandbox) | Give each untrusted job a fresh microVM. Keep the GitHub App key, model key, database credentials and Vercel credentials on the trusted host. |

For a zero-cost trial, check [Oracle Cloud Always Free](https://docs.oracle.com/en-us/iaas/Content/FreeTier/freetier_topic-Always_Free_Resources.htm) for an available Arm VM. Verify the service images and Node dependencies on Arm first. Capacity is regional and idle VMs can be reclaimed. A paid VM is more predictable for a résumé link. Budget for the model provider separately.

## What the free tier covers

[Vercel Sandbox Hobby](https://vercel.com/docs/sandbox/pricing) allows 45 minutes per session, 5 active CPU-hours and 420 GB-hours of memory per month. For example, a 4 GB sandbox running for 10 minutes uses about 0.67 GB-hours. At 3 active CPU-minutes per task, 100 tasks would consume the entire CPU allowance. Count imports, reviews and retries too. This is an illustration, not a benchmark. Measure a real session before setting limits.

[Daemons on Hobby](https://vercel.com/docs/daemons/limits) have a separate 420 GB-hour monthly allowance. Even the smallest 1 GiB instance exhausts it in about 17.5 days of continuous operation. Check [Hobby eligibility](https://vercel.com/docs/plans/hobby) for the intended use.

## Implementation order

1. **Prove the execution path privately.** Keep Docker for local use. Add a remote executor and start with the fixture in [examples/fixture](../examples/fixture). Restore a checkpoint in an ephemeral sandbox, run the tests, edit a file, save the checkpoint and destroy the sandbox. Restore into a new sandbox and verify both the file and the review diff. Test cancellation and timeout without replaying a command.
2. **Cover every Docker dependency.** Include [session creation and deletion](../src/api/service.ts), [GitHub import](../src/github/checkout.ts), [review generation](../src/review/build.ts), [worker cleanup](../src/jobs/worker.ts), [readiness](../src/jobs/health.ts) and [cache ownership](../src/sandbox/cache.ts). Exercise the interactive shell, browser, dependency installer and network proxy. The hosted process must fail closed if the remote executor is down. Never fall back to running repository code on the trusted host.
3. **Separate import from execution.** Fetch only the authorized revision using scoped credentials in a disposable importer. Pass a credential-free archive to a different sandbox. Explicitly disable persistence for private workspaces and start with [outbound traffic denied](https://vercel.com/docs/sandbox/concepts/firewall). Preserve the approved package and web gateways. Stop the sandbox after saving work, reserve time for checkpointing before the provider deadline, and clean up abandoned instances after worker crashes.
4. **Set up the hosted GitHub App.** Keep local settings separate. Use the [GitHub setup guide](operations.md#github-app-setup) with `NODE_ENV=production`, `ZUSE_AUTH_MODE=github`, `ZUSE_PUBLIC_ORIGIN=https://your-host` and callback `https://your-host/auth/github/callback`. Allow installation by other accounts. Ask recruiters to [select only the repository they want to try](https://docs.github.com/en/apps/using-github-apps/installing-a-github-app-from-a-third-party). For PRs, follow [publishing permissions and approval](operations.md#publishing-permissions). Keep the server-side encryption key stable and back it up separately.
5. **Limit the pilot.** Start with one agent worker using `ZUSE_WORKER_CONCURRENCY=1` and `ZUSE_GLOBAL_SANDBOXES=2`. [Building a review](../src/review/service.ts#L28) needs two free slots to compare the original and edited workspaces. With two slots, a review must wait for active runs and imports to finish. Add invite enforcement and a deployment-wide usage cutoff across imports, runs, reviews and publishing. Existing per-user token quotas do not cap total hosting costs. Explain which code goes to the model provider, how long data is kept and how to delete it.
6. **Verify before sharing.** Use two independent GitHub accounts and disposable repos. Verify that one account cannot read, restore or publish the other's work. Test revoked installations, interrupted streams, exhausted quotas, failed cleanup, expired sessions and a full approved PR on a test repo. Complete the [isolation and retention review](../spec.md#L93) before inviting external users.

## Private staging checks

After the hosted executor is implemented, supply production settings to the API and worker through the host's secret store. From a clean checkout, run the following with build and runtime tooling installed. The current scripts use `tsx` from dev dependencies.

```sh
npm ci --include=dev --ignore-scripts
npm run build
npm run db:migrate
npm run storage:init
```

Supervise `npm run api` and `npm run worker` separately. Put only the API behind the HTTPS proxy, preserve the original Host header for GitHub login and disable buffering for event streams. Keep storage and queue ports private. Check `/readyz` for worker and execution availability, then test login, import, edit, review and publication through the public hostname with access restricted to testers. A successful `/healthz` alone only confirms the API is reachable.
