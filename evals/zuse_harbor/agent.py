"""Harbor owns the environment. Zuse runs outside it and can only issue remote Pi tools."""
import asyncio
import base64
import contextlib
import difflib
import json
import os
import shlex
import shutil
import tempfile
import uuid
from pathlib import Path

from harbor.agents.base import BaseAgent
from harbor.agents.capabilities import AgentCapabilities
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext

from .runtime import ROOT, sha256
from .trajectory import convert
from .observability import active_trial


class ZuseInfrastructureError(RuntimeError):
    pass


class ZuseConfigurationError(RuntimeError):
    pass


class ZuseAgentError(RuntimeError):
    pass


# Only kills processes created during the rollout, identified by PID AND kernel start time.
# This also finds background processes that detached from the shell process group.
PROCESS_GUARD = r"""
const fs = require('node:fs');
const snapshot = () => Object.fromEntries(fs.readdirSync('/proc').filter(p => /^\d+$/.test(p)).flatMap(p => {
  try { const s = fs.readFileSync('/proc/'+p+'/stat','utf8'); const fields = s.slice(s.lastIndexOf(')')+2).split(' ');
    return [[p, fields[19]]]; } catch { return []; }
}));
const path = process.argv[1];
if (process.argv[2] === 'save') fs.writeFileSync(path, JSON.stringify(snapshot()));
else {
 const baseline = JSON.parse(fs.readFileSync(path,'utf8'));
 const keep = new Set(['1']);
 let ancestor = process.pid;
 while (ancestor > 1) {
  keep.add(String(ancestor));
  try { const stat = fs.readFileSync('/proc/'+ancestor+'/stat','utf8');
    ancestor = Number(stat.slice(stat.lastIndexOf(')')+2).split(' ')[1]); } catch { break; }
 }
 for (let round=0; round<5; round++) {
  const current = snapshot();
  for (const [pid, start] of Object.entries(current)) if (!keep.has(pid) && baseline[pid] !== start)
    try { process.kill(Number(pid), 'SIGKILL'); } catch(e) { if(e.code !== 'ESRCH') throw e; }
 }
}
"""


class ZuseAgent(BaseAgent):
    capabilities = AgentCapabilities(atif=True)

    def __init__(self, *args, runtime: str, limiter: str, rpm: int = 30, version: str = "unknown",
                 runtime_sha256: str, require_shallow_git: bool = False, python_environment: str | None = None,
                 capture_workspace_diff: bool = False, **kwargs):
        super().__init__(*args, **kwargs)
        self.runtime = Path(runtime)
        self.limiter = limiter
        self.rpm = rpm
        self._version = version
        self.runtime_sha256 = runtime_sha256
        self.require_shallow_git = require_shallow_git
        self.capture_workspace_diff = capture_workspace_diff
        self.original_workspace = None
        self.shell_prefix = (f"source /opt/miniconda3/bin/activate && conda activate {shlex.quote(python_environment)} && "
                             if python_environment else "")
        self.remote = "/opt/zuse-eval-runtime"
        self.state = f"/tmp/zuse-eval-{uuid.uuid4().hex}"
        self.node = f"{self.remote}/node"
        self.cwd = "/"
        self.events = []

    @staticmethod
    def name() -> str:
        return "zuse"

    def version(self) -> str:
        return self._version

    @classmethod
    def preflight(cls, kwargs=None, env=None):
        if not os.environ.get("ZUSE_API_KEY") or not os.environ.get("ZUSE_MODEL"):
            raise ValueError("Set ZUSE_API_KEY and ZUSE_MODEL (or use the repo .env).")
        if not shutil.which("node"):
            raise ValueError("Node.js is required on the Harbor controller.")

    async def setup(self, environment: BaseEnvironment) -> None:
        if sha256(self.runtime) != self.runtime_sha256:
            raise ZuseConfigurationError("Tool runtime checksum changed since the run was created.")
        probe = await environment.exec("uname -m; pwd; command -v bash; command -v tar", timeout_sec=15)
        lines = (probe.stdout or "").splitlines()
        if probe.return_code or not lines or lines[0] != "x86_64":
            raise ZuseConfigurationError("v1 requires a Linux x64/glibc task image with bash and tar.")
        self.cwd = lines[1]
        await environment.upload_file(self.runtime, f"{self.state}.tar.gz")
        install = await environment.exec(f"mkdir -p {shlex.quote(self.remote)} {shlex.quote(self.state)} && "
            f"tar -xzf {shlex.quote(self.state + '.tar.gz')} -C {shlex.quote(self.remote)} && "
            f"chmod +x {shlex.quote(self.node)} {self.remote}/bin/* && {shlex.quote(self.node)} --version", timeout_sec=180)
        if install.return_code:
            raise ZuseInfrastructureError("Cannot install the portable Pi tool runtime: " + (install.stderr or ""))
        # Temporal verifier isolation: hidden assets stay on the controller until rollout is over.
        isolation = await environment.exec('for p in /tests /solution /solutions; do '
            '[ ! -e "$p" ] && [ ! -L "$p" ] || exit 1; done', timeout_sec=10)
        if isolation.return_code:
            raise ZuseConfigurationError("Task image exposes a reserved verifier/solution path before execution.")
        if self.require_shallow_git:
            history = await environment.exec('test "$(git rev-list --all --count)" = 1 && test "$(git rev-parse --is-shallow-repository)" = true && test -z "$(git remote)"', cwd=self.cwd, timeout_sec=30)
            if history.return_code:
                raise ZuseConfigurationError("SWE-bench task exposes Git history beyond the isolated base commit/tree.")
        python = None
        if self.shell_prefix:
            command = self.shell_prefix + "python -c 'import json, sys; print(json.dumps(dict(executable=sys.executable, version=sys.version)))'"
            probe = await environment.exec(command, cwd=self.cwd, timeout_sec=30)
            if probe.return_code:
                raise ZuseConfigurationError("Cannot activate the task's prepared Python environment: " + (probe.stderr or ""))
            python = json.loads(probe.stdout)
        self.logs_dir.mkdir(parents=True, exist_ok=True)
        (self.logs_dir / "environment.json").write_text(json.dumps({"cwd": self.cwd,
            "runtime_sha256": self.runtime_sha256, "git_history_isolated": self.require_shallow_git,
            "python": python,
            "isolation": "hidden assets absent; rollout processes reaped before verifier"}), encoding="utf-8")

    async def guard(self, environment, action):
        command = f"{shlex.quote(self.node)} -e {shlex.quote(PROCESS_GUARD)} {shlex.quote(self.state + '/processes.json')} {action}"
        result = await environment.exec(command, timeout_sec=15)
        if result.return_code:
            raise ZuseInfrastructureError("Cannot establish/clean the rollout process boundary: " + (result.stderr or ""))

    async def execute_tool(self, environment, call):
        payload = base64.b64encode(json.dumps(call, ensure_ascii=False).encode()).decode()
        command = " ".join(map(shlex.quote, [self.node, f"{self.remote}/docker/sandbox/eval-executor.ts", self.cwd, self.state, payload]))
        # The task-local server and all shell helpers inherit this environment.
        result = await environment.exec(f"{self.shell_prefix}export PATH={shlex.quote(self.remote + '/bin')}:$PATH && " + command, cwd=self.cwd)
        if result.return_code:
            raise ZuseInfrastructureError("Tool transport failed: " + (result.stderr or ""))
        try:
            messages = [json.loads(line) for line in (result.stdout or "").splitlines()]
            return next(message["result"] for message in reversed(messages) if message.get("type") == "result")
        except (ValueError, StopIteration, KeyError) as error:
            raise ZuseInfrastructureError("Invalid Pi tool transport response.") from error

    async def capture_patch(self, environment):
        if not self.baseline:
            if not self.original_workspace:
                (self.logs_dir / "patch-unavailable.json").write_text('{"reason":"Initial task workspace is not a Git repository."}', encoding="utf-8")
            if self.cwd != "/":
                size = await environment.exec(f"du -sb {shlex.quote(self.cwd)}", timeout_sec=30)
                try:
                    workspace_size = int((size.stdout or "").split()[0])
                except (ValueError, IndexError):
                    workspace_size = None
                if size.return_code == 0 and workspace_size is not None and workspace_size <= 128 * 1024 * 1024:
                    await environment.download_dir(self.cwd, self.logs_dir / "workspace")
                    if self.original_workspace:
                        before = Path(self.original_workspace.name) / "workspace"
                        after = self.logs_dir / "workspace"
                        names = {p.relative_to(root) for root in (before, after) for p in root.rglob("*") if p.is_file() and not p.is_symlink()}
                        changes = []
                        for relative in sorted(names):
                            if any(part in ("__pycache__", ".pytest_cache") for part in relative.parts):
                                continue
                            old, new = before / relative, after / relative
                            old_bytes = old.read_bytes() if old.is_file() and not old.is_symlink() else b""
                            new_bytes = new.read_bytes() if new.is_file() and not new.is_symlink() else b""
                            if old_bytes == new_bytes:
                                continue
                            try:
                                old_text, new_text = old_bytes.decode("utf-8"), new_bytes.decode("utf-8")
                                lines = difflib.unified_diff(old_text.splitlines(keepends=True), new_text.splitlines(keepends=True),
                                    fromfile="a/" + relative.as_posix() if old.exists() else "/dev/null",
                                    tofile="b/" + relative.as_posix() if new.exists() else "/dev/null")
                                changes.extend(line if line.endswith("\n") else line + "\n\\ No newline at end of file\n" for line in lines)
                            except UnicodeError:
                                changes.append(f"Binary file changed: {relative.as_posix()}\n")
                        (self.logs_dir / "patch.diff").write_text("".join(changes), encoding="utf-8", newline="")
                else:
                    (self.logs_dir / "workspace-unavailable.json").write_text(json.dumps({"reason": "Workspace exceeds 128 MiB or cannot be sized; use task-specific Harbor artifacts.", "size": workspace_size}), encoding="utf-8")
            return
        # A temporary index preserves the agent's real index and includes new and binary files.
        command = r'''base=$(git rev-parse HEAD 2>/dev/null) || exit 42
index=$(mktemp); rm -f "$index"
GIT_INDEX_FILE="$index" git read-tree "$base" && GIT_INDEX_FILE="$index" git add -A && GIT_INDEX_FILE="$index" git diff --cached --binary "$base"
code=$?; rm -f "$index"; exit "$code"'''
        # The immutable baseline is captured before the agent can change HEAD.
        baseline = getattr(self, "baseline", None)
        if baseline:
            command = command.replace('base=$(git rev-parse HEAD 2>/dev/null) || exit 42', f"base={shlex.quote(baseline)}")
        result = await environment.exec(command, cwd=self.cwd, timeout_sec=60)
        if result.return_code == 42:
            (self.logs_dir / "patch-unavailable.json").write_text('{"reason":"Task workspace is not a Git repository."}', encoding="utf-8")
        elif result.return_code:
            raise ZuseInfrastructureError("Could not capture the workspace patch.")
        else:
            (self.logs_dir / "patch.diff").write_text(result.stdout or "", encoding="utf-8", newline="")

    async def run(self, instruction: str, environment: BaseEnvironment, context: AgentContext) -> None:
        baseline = await environment.exec("git rev-parse HEAD", cwd=self.cwd, timeout_sec=10)
        self.baseline = (baseline.stdout or "").strip() if baseline.return_code == 0 else None
        if not self.baseline and self.capture_workspace_diff:
            self.original_workspace = tempfile.TemporaryDirectory(prefix="zuse-eval-before-")
            await environment.download_dir(self.cwd, Path(self.original_workspace.name) / "workspace")
        await self.guard(environment, "save")
        stderr = (self.logs_dir / "controller-stderr.txt").open("wb")
        try:
            self.process = await asyncio.create_subprocess_exec(shutil.which("node"), "--import", "tsx", str(ROOT / "src/evals/bridge.ts"),
                cwd=ROOT, stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
                stderr=stderr, limit=8 * 1024 * 1024)
        finally:
            stderr.close()
        current_tool = None
        result = None
        transport_error = None

        async def send(message):
            if self.process.returncode is None:
                self.process.stdin.write((json.dumps(message) + "\n").encode())
                await self.process.stdin.drain()

        async def tool(call):
            nonlocal transport_error
            try:
                value = await self.execute_tool(environment, call)
                await send({"id": call["id"], "result": value})
            except asyncio.CancelledError:
                raise
            except Exception as error:
                transport_error = str(error)
                await send({"id": call["id"], "error": "Harbor tool transport failed."})
                await send({"type": "cancel"})

        try:
            trace = active_trial(self.logs_dir)
            await send({"instruction": instruction, "cwd": self.cwd, "logs": str(self.logs_dir.resolve()),
                        "trace": trace is not None,
                        "limiter": self.limiter, "rpm": self.rpm})
            async for line in self.process.stdout:
                message = json.loads(line)
                kind = message.get("type")
                if trace:
                    trace.bridge(message)
                if kind == "tool":
                    if current_tool and not current_tool.done():
                        raise ZuseInfrastructureError("Concurrent tools violate the sequential adapter contract.")
                    current_tool = asyncio.create_task(tool(message))
                elif kind == "cancel_tool":
                    if current_tool:
                        current_tool.cancel()
                elif kind == "event":
                    self.events.append(message["event"])
                elif kind == "finished":
                    result = message["result"]
                elif kind == "provider_status":
                    print(message["message"], flush=True)
            await self.process.wait()
            if transport_error:
                raise ZuseInfrastructureError(transport_error)
            if self.process.returncode or result is None:
                raise ZuseInfrastructureError("Zuse controller exited without a complete result; inspect controller-stderr.txt.")
        finally:
            if current_tool:
                current_tool.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await current_tool
            if self.process.returncode is None:
                with contextlib.suppress(BrokenPipeError, ConnectionResetError):
                    await send({"type": "cancel"})
                try:
                    await asyncio.wait_for(self.process.wait(), timeout=10)
                except asyncio.TimeoutError:
                    self.process.kill()
                    await self.process.wait()
            # Fail closed if rollout processes cannot be stopped before tests are uploaded.
            await asyncio.shield(self.guard(environment, "clean"))
            try:
                await self.capture_patch(environment)
            finally:
                if self.original_workspace:
                    self.original_workspace.cleanup()
            saved = self.logs_dir / "zuse.json"
            if result is None and saved.exists():
                result = json.loads(saved.read_text(encoding="utf-8"))
            if result:
                context.n_input_tokens = result["inputTokens"]
                context.n_output_tokens = result["outputTokens"]
                context.n_cache_tokens = result["cacheTokens"]
            completed = [event for event in self.events if event["type"] == "tool.completed"]
            context.metadata = {"llm_calls": result.get("llmCalls") if result else None,
                "tool_calls": sum(event["type"] == "tool.started" for event in self.events),
                "completed_tool_calls": len(completed), "failed_tool_calls": sum(event["isError"] for event in completed),
                "rate_limit_wait_ms": result.get("rateLimitWaitMs") if result else None,
                "http_retries": result.get("httpRetries") if result else None,
                "rate_limit_responses": result.get("rateLimitResponses") if result else None,
                "usage_complete": result.get("usageComplete", False) if result else False,
                "failure_class": result.get("failureClass") if result else None,
                "agent_status": result.get("status") if result else "interrupted"}
            convert(self.logs_dir, self.model_name or os.environ["ZUSE_MODEL"], self._version)
        if result and result["status"] not in ("completed",):
            reason = next((event.get("error") for event in reversed(self.events) if event.get("error")), "Agent stopped without completing.")
            error_type = {"infrastructure": ZuseInfrastructureError, "configuration": ZuseConfigurationError}.get(result.get("failureClass"), ZuseAgentError)
            raise error_type(reason)
