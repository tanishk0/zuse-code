# Local testing

```powershell
npm run build
npm test
npm run test:docker
npm run test:api
```

To exercise a full cold Next.js preview, set `ZUSE_TEST_NEXT=1` when running
`node --import tsx --test --test-name-pattern="cold Next" test/integration/jobs.test.ts`.
This optional test uses local Compose services and downloads dependencies from
the public registry. It interrupts one heartbeat in a private test schema and
verifies that the worker recovers, renders the page and resumes the browser on
the next instruction.

`npm test` includes a local scripted model endpoint and real Pi tools. Use
Node.js 22.19+ and a working Bash with Node on its PATH. On Windows, verify
Git Bash from the same PowerShell environment that runs the tests.

```powershell
& "$env:ProgramFiles\Git\bin\bash.exe" -c 'printf "Bash ready\n" && node --version'
```

If Git Bash reports an MSYS access error before printing the marker, run the
suite in an environment where Git Bash can start. To test the repetition
rules independently of shell startup, run
`node --import tsx --test test/repetition.test.ts`. The full suite also checks
that cancellation stops a real child process.

`npm run test:docker` requires the built image and running Docker;
it runs real containers and fails if Docker is unavailable. It checks all seven
file/shell tools plus the trusted npm installer, parallel independent workspaces, host-file preservation, resource settings,
disk exhaustion, credential boundaries, cancellation, deadlines, detached-child
cleanup, container removal and the host Pi loop calling remote tools. It also tests
archive fidelity, saved context across app restarts, sandbox cleanup, checkpoint
integrity, real public package installation, offline lifecycle/build/test execution,
lockfile updates, and recovery from an app killed during a shell command. Test files run
serially to avoid competing with each other's intentionally short deadlines.
`test:api` additionally requires the Compose services. It uses an isolated database
schema and temporary object bucket to verify migrations, ownership, validation,
concurrency, cancellation, S3-backed restoration, and failed uploads.
