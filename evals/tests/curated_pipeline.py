"""Two real curated Harbor tasks through Zuse and a local fake model, without provider spend.

The fake model checks the Python/tool/isolation setup but deliberately does not fix the bugs.
Expected rewards are zero; this is integration evidence, not an agent performance baseline.
"""
import json
import os
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
calls = []


class Model(BaseHTTPRequestHandler):
    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        calls.append(body)
        if not any(message.get("role") == "tool" for message in body["messages"]):
            command = "python -c 'import pytest, numpy; print(\"Python dependencies ready\")' && test -n \"$(find . -name '*.py' -print -quit)\" && for p in /tests /solution /solutions; do test ! -e \"$p\" || { test -d \"$p\" && test ! -L \"$p\" && test -z \"$(ls -A \"$p\")\"; } || exit 1; done"
            command += " && printf 'integration probe\\n' > zuse-eval-probe.txt"
            delta = {"role": "assistant", "tool_calls": [{"index": 0, "id": "probe", "type": "function",
                "function": {"name": "exec_command", "arguments": json.dumps({"cmd": command})}}]}
            reason = "tool_calls"
        else:
            delta, reason = {"role": "assistant", "content": "Integration probe finished; code left unchanged."}, "stop"
        payload = {"id": "probe-response", "object": "chat.completion.chunk", "created": 1, "model": "scripted-curated-probe",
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
    env = {**os.environ, "ZUSE_API_KEY": "scripted-curated-probe", "ZUSE_MODEL": "scripted-curated-probe",
        "ZUSE_BASE_URL": f"http://127.0.0.1:{server.server_port}/v1", "PYTHONUTF8": "1", "PYTHONIOENCODING": "utf-8",
        "ZUSE_EVAL_INTEGRATION_TEST": "1"}
    try:
        subprocess.run([sys.executable, "-m", "zuse_harbor", "run", "--limit", "1", "--label", "integration-only-fake-model"],
            cwd=ROOT / "evals", env=env, check=True)
        run_dir = max((ROOT / "evals/runs").glob("*/manifest.json"), key=lambda p: p.stat().st_mtime).parent
        summary = json.loads((run_dir / "summary.json").read_text())
        assert summary["score_valid"] and summary["overall"]["completed_tasks"] == 2, summary
        assert not summary["comparison_eligible"] and not summary["comparisons"]
        assert len(calls) == 4, len(calls)
        for row in summary["tasks"]:
            assert row.get("title") and row.get("split") == "development", row
            assert row["reward_valid"] and row["reward"] == 0, row
            assert row["llm_calls"] == 2 and row["tool_calls"] == 1 and row["failed_tool_calls"] == 0, row
            assert row["input_tokens"] == 200 and row["output_tokens"] == 40, row
            assert row["checks"] and row["checks"]["failed"] > 0, row
            assert "+integration probe" in Path(row["artifacts"]["patch"]).read_text(), row
        before = {p: p.read_bytes() for p in (run_dir / "harbor").glob("*/*/result.json")}
        subprocess.run([sys.executable, "-m", "zuse_harbor", "resume", run_dir.name], cwd=ROOT / "evals", env=env, check=True)
        assert len(calls) == 4 and all(p.read_bytes() == content for p, content in before.items())
        print(f"Curated integration passed: both Python images, Zuse tools, isolation, grading, usage and resume. Run: {run_dir.name}")
    finally:
        server.shutdown()
