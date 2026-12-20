"""Run the real Langfuse SDK against a loopback OTLP + scores receiver."""
import gzip
import json
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import ExportTraceServiceRequest
from zuse_harbor import observability as obs


class LiveTests(unittest.IsolatedAsyncioTestCase):
    def test_frozen_verifier_matches_corrected_install_only(self):
        from zuse_harbor.swebench_lite import pin_pytest_verifier
        with tempfile.TemporaryDirectory() as temp:
            task = Path(temp) / "pytest-dev__pytest-7220"
            script = task / "tests/test.sh"
            script.parent.mkdir(parents=True)
            script.write_bytes(b"python -m pip install -e .\npytest testing/test_nodes.py\n")
            self.assertEqual(pin_pytest_verifier(task), "5.4.1.dev380+g56bf819c2.d20260815")
            self.assertEqual(script.read_bytes(), b"SETUPTOOLS_SCM_PRETEND_VERSION=5.4.1.dev380+g56bf819c2.d20260815 "
                             b"python -m pip install -e .\npytest testing/test_nodes.py\n")
            self.assertIsNone(pin_pytest_verifier(Path(temp) / "unrelated"))

    async def test_real_sdk_stream_and_grade(self):
        spans, scores, headers = [], [], []

        class Receiver(BaseHTTPRequestHandler):
            def do_POST(self):
                body = self.rfile.read(int(self.headers["Content-Length"]))
                if self.headers.get("Content-Encoding") == "gzip":
                    body = gzip.decompress(body)
                if self.path.endswith("/otel/v1/traces"):
                    headers.append(self.headers.get("x-langfuse-ingestion-version"))
                    batch = ExportTraceServiceRequest.FromString(body)
                    for resource in batch.resource_spans:
                        for scope in resource.scope_spans:
                            spans.extend(scope.spans)
                    response = b""
                else:
                    scores.extend(item["body"] for item in json.loads(body)["batch"])
                    response = b'{"successes":[],"errors":[]}'
                self.send_response(200)
                self.send_header("Content-Type", "application/json" if response else "application/x-protobuf")
                self.end_headers()
                self.wfile.write(response)

            def log_message(self, *_args):
                pass

        server = ThreadingHTTPServer(("127.0.0.1", 0), Receiver)
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        client = obs.connect(dict(LANGFUSE_BASE_URL=f"http://127.0.0.1:{server.server_port}",
                                  LANGFUSE_PUBLIC_KEY="pk-lf-unit", LANGFUSE_SECRET_KEY="sk-lf-unit"))
        self.addCleanup(client.shutdown)
        key = "bigcode/python-112"
        item_id = obs.identifier("dataset/" + key)
        dataset = SimpleNamespace(id="suite", items=[SimpleNamespace(id=item_id)])
        manifest = dict(run_id="run-1", model={"model": "test-model"}, source_hash="source",
                        zuse_commit="commit", prompt_version="v9")
        prior = dict(task_checksum="x", reward_valid=True, success=False, execution_time_seconds=10,
                     llm_calls=3, input_tokens=12, output_tokens=8)
        tracker = obs.Tracker(client, manifest, {key: prior}, "baseline")
        job = Mock()
        with tempfile.TemporaryDirectory() as tmp, patch.object(client, "get_dataset", return_value=dataset):
            await tracker.attach(job, Path(tmp), {"name": "humanevalfix"})
            event = SimpleNamespace(task_name=key, trial_id="a1", trial_name="trial")
            folder = Path(tmp) / "trial"
            folder.mkdir()
            await job.on_trial_started.call_args.args[0](event)
            trace = obs.active_trial(folder / "agent")
            trace.bridge(dict(type="generation.started"))
            trace.bridge(dict(type="provider_status", message="secret"))
            trace.bridge(dict(type="generation.ended", usage=dict(input=5, output=2, cacheRead=3, cacheWrite=0), error=False))
            trace.bridge(dict(type="event", event=dict(type="tool.started", id=1, name="updateTask", target="secret")))
            trace.bridge(dict(type="event", event=dict(type="tool.completed", id=1, isError=False, text="secret")))
            await tracker.flush()
            self.assertIn("Model response", [s.name for s in spans])
            self.assertFalse(scores)
            await job.on_verification_started.call_args.args[0](event)
            result = dict(id="a1", task_name=key, task_checksum="x", reward_valid=True,
                          verifier_result={"rewards": {"reward": 1}}, started_at="2026-12-20T00:00:00Z",
                          finished_at="2026-12-20T00:00:06Z", agent_result=dict(n_input_tokens=8, n_output_tokens=2,
                          metadata=dict(rate_limit_responses=1, rate_limit_wait_ms=500, llm_calls=2)))
            (folder / "result.json").write_text(json.dumps(result))
            await job.on_trial_ended.call_args.args[0](event)
            await tracker.flush()
            self.assertIsNone(obs.active_trial(folder / "agent"))
        self.assertEqual(set(headers), {"4"})
        self.assertEqual({s.name for s in spans}, {"Trial started", "HTTP 429", "Model response", "updateTask",
                                                   "Harbor verification", "python-112"})
        self.assertEqual(len({s.trace_id for s in spans}), 1)
        root = next(s for s in spans if s.name == "python-112")
        attrs = {a.key:a.value.string_value for a in root.attributes}
        self.assertEqual(attrs["langfuse.experiment.item.id"], item_id)
        self.assertEqual(attrs["langfuse.experiment.item.root_observation_id"], root.span_id.hex())
        self.assertNotIn("secret", str(spans)+str(scores))
        values = {s["name"]:s["value"] for s in scores}
        self.assertEqual(values["change"], "Newly solved")
        self.assertEqual(values["tokensDelta"], -10)
        self.assertEqual(values["attempt429s"], 1)
        self.assertEqual(values["resolved"], 1)

    async def test_unavailable_and_scripted_runs(self):
        with patch.object(obs, "settings", side_effect=OSError):
            self.assertIsNone(await obs.create_tracker({"agent": "zuse"}))
        with patch.object(obs, "settings") as settings:
            self.assertIsNone(await obs.create_tracker({"agent":"zuse","comparison_eligible":False}))
            settings.assert_not_called()

    def test_invalid_or_changed_verifier_has_no_delta(self):
        row = dict(reward_valid=True, success=False, task_checksum="new", failure_class="agent", agent_timeout=False,
                   input_tokens=None,output_tokens=None,rate_limit_wait_ms=None,execution_time_seconds=5,
                   llm_calls=None,tool_calls=2,failed_tool_calls=0,rate_limit_responses=None,http_retries=None,checks=None)
        values = obs.scores(row, False, row)
        self.assertNotIn("resolved", values)
        self.assertNotIn("tokens", values)
        self.assertEqual(values["outcome"], "Verifier error")
        self.assertEqual(obs.scores(row,True,dict(row,task_checksum="old"))["change"], "Changed task")
        self.assertEqual(obs.scores(row,True,dict(row,verifier_error=True))["change"], "Unscored")
        previous = dict(row, success=True)
        self.assertEqual(obs.scores(row, True, previous)["change"], "Regressed")
