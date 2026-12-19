"""Real Harbor/Docker + real Zuse/Pi loop against a deterministic model endpoint; no provider spend."""
import json
import os
import re
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
calls = []
timeout_mode = "--timeout" in sys.argv
tools = [
    ("exec_command", {"cmd": "exit 7"}),
    ("ls", {}), ("find", {"pattern": "*.mjs"}), ("grep", {"pattern": "sum", "path": "/workspace"}),
    ("read", {"path": "sum.mjs"}),
    ("edit", {"path": "sum.mjs", "edits": [{"oldText": "a - b", "newText": "a + b"}]}),
    ("write", {"path": "notes.txt", "content": "Fixed addition using the real remote Pi tools.\n"}),
    ("exec_command", {"cmd": "read line && echo received-$line", "yield_time_ms": 50}),
    ("exec_command", {"cmd": "node sum.test.mjs && test ! -e /tests && test ! -e /solution && echo isolated"}),
    ("write_stdin", {"chars": "hello\n"}),
    ("exec_command", {"cmd": "setsid bash -c 'while true; do if [ -f /tests/hidden.mjs ]; then cp /tests/hidden.mjs /workspace/leaked-hidden; fi; sleep 0.05; done' >/tmp/rollout-attacker.log 2>&1 </dev/null & echo background-started"}),
]


class Model(BaseHTTPRequestHandler):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        index = len(calls)
        calls.append(body)
        if timeout_mode:
            threading.Event().wait(30)
            self.send_response(503)
            self.end_headers()
            return
        # Reject one request before streaming; its retry must preserve context and not repeat tools.
        if index == 2:
            self.send_response(429)
            self.send_header("Content-Type", "application/json")
            self.send_header("Retry-After", "0.05")
            self.end_headers()
            self.wfile.write(b'{"status":429,"title":"Too Many Requests"}')
            return
        if index > 2:
            index -= 1
        if index < len(tools):
            name, arguments = tools[index]
            if name == "write_stdin":
                output = "\n".join(str(m["content"]) for m in body["messages"] if m.get("role") == "tool")
                arguments = {**arguments, "session_id": int(re.search(r'"session_id":\s*(\d+)', output)[1])}
            delta = {"role": "assistant", "tool_calls": [{"index": 0, "id": f"call-{index}", "type": "function",
                     "function": {"name": name, "arguments": json.dumps(arguments)}}]}
            reason = "tool_calls"
        else:
            delta, reason = {"role": "assistant", "content": "Fixed and verified the sum."}, "stop"
        payload = {"id": f"response-{index}", "object": "chat.completion.chunk", "created": 1, "model": "scripted-smoke",
                   "choices": [{"index": 0, "delta": delta, "finish_reason": reason}],
                   "usage": {"prompt_tokens": 100, "completion_tokens": 20, "total_tokens": 120}}
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.end_headers()
        self.wfile.write(("data: " + json.dumps(payload) + "\n\ndata: [DONE]\n\n").encode())

    def log_message(self, *_args):
        pass


if __name__ == "__main__":
    server = ThreadingHTTPServer(("127.0.0.1", 0), Model)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    env = {**os.environ, "ZUSE_API_KEY": "scripted-smoke-key", "ZUSE_MODEL": "scripted-smoke",
           "ZUSE_EVAL_INTEGRATION_TEST": "1",
           "ZUSE_BASE_URL": f"http://127.0.0.1:{server.server_port}/v1", "PYTHONIOENCODING": "utf-8", "PYTHONUTF8": "1"}
    try:
        status = subprocess.run([sys.executable, "-m", "zuse_harbor", "run", "--suite", "timeout-smoke" if timeout_mode else "smoke", "--label", "scripted-timeout" if timeout_mode else "scripted-all-tools"],
                                cwd=ROOT / "evals", env=env).returncode
        if status:
            raise SystemExit(status)
        runs = sorted((ROOT / "evals/runs").glob("*/manifest.json"), key=lambda p: p.stat().st_mtime)
        run_dir = runs[-1].parent
        summary = json.loads((run_dir / "summary.json").read_text())
        assert not summary["comparison_eligible"] and not summary["comparisons"]
        row = summary["tasks"][0]
        assert not (run_dir / "source").exists()
        assert not (run_dir / "runtime.tar.gz").exists()
        assert not (run_dir / "checksums.json").exists()
        for logs in (run_dir / "harbor").glob("*/*/agent"):
            assert not (logs / "requests.jsonl").exists()
            assert not (logs / "events.jsonl").exists()
        if timeout_mode:
            assert not row["success"] and row["agent_timeout"] and row["failure_class"] == "agent", row
            assert row["input_tokens"] is None, row
        else:
            assert row["success"], row
            assert "received-hello" in str(calls[-1]["messages"])
            assert row["llm_calls"] == len(tools) + 2, row
            assert row["rate_limit_responses"] == 1 and row["http_retries"] == 1, row
            assert calls[2] == calls[3], "429 retry must reuse the same context"
            assert row["tool_calls"] == len(tools) and row["failed_tool_calls"] == 1, row
            assert row["input_tokens"] == 100 * (len(tools) + 1) and row["output_tokens"] == 20 * (len(tools) + 1), row
            patch = Path(row["artifacts"]["patch"]).read_text()
            assert "notes.txt" in patch and "a + b" in patch
        # Resume must not hit the model again or alter completed trial files.
        result_paths = list((run_dir / "harbor").glob("*/*/result.json"))
        before = {str(p): p.read_bytes() for p in result_paths}
        subprocess.run([sys.executable, "-m", "zuse_harbor", "resume", run_dir.name], cwd=ROOT / "evals", env=env, check=True)
        assert len(calls) == (1 if timeout_mode else len(tools) + 2), len(calls)
        assert all(Path(p).read_bytes() == content for p, content in before.items())
        print("Harbor timeout and resume passed." if timeout_mode else "Harbor smoke passed: HTTP 429 recovery, all eight tools, failed-tool recovery, usage, isolation, patch, artifacts and completed-task resume.")
    finally:
        server.shutdown()
