"""Convert Pi's durable messages to Harbor's validated trajectory schema."""
import json
from pathlib import Path
from harbor.models.trajectories.trajectory import Trajectory


def convert(logs: Path, model: str, version: str):
    steps, calls = [], {}
    native = logs / "native.jsonl"
    for line in native.read_text(encoding="utf-8").splitlines() if native.exists() else []:
        entry = json.loads(line)
        message = entry.get("message", {})
        role = message.get("role")
        parts = message.get("content", [])
        text = parts if isinstance(parts, str) else "\n".join(
            p.get("text", "") for p in parts if p.get("type") == "text")
        if role == "toolResult":
            owner = calls.get(message.get("toolCallId"))
            if owner is not None:
                owner.setdefault("observation", {"results": []})["results"].append({
                    "source_call_id": message["toolCallId"], "content": text,
                    "extra": {"is_error": message.get("isError", False)}})
            continue
        if role not in ("user", "assistant", "system"):
            continue
        step = {"step_id": len(steps) + 1, "source": "agent" if role == "assistant" else role, "message": text}
        if role == "assistant":
            step["model_name"] = model
            step["llm_call_count"] = 1
            tool_calls = [{"tool_call_id": p["id"], "function_name": p["name"], "arguments": p["arguments"]}
                          for p in parts if p.get("type") == "toolCall"]
            if tool_calls:
                step["tool_calls"] = tool_calls
                for call in tool_calls:
                    calls[call["tool_call_id"]] = step
            usage = message.get("usage", {})
            if usage.get("totalTokens", 0) > 0:
                step["metrics"] = {"prompt_tokens": usage.get("input", 0) + usage.get("cacheRead", 0) + usage.get("cacheWrite", 0),
                                   "completion_tokens": usage.get("output", 0), "cached_tokens": usage.get("cacheRead", 0)}
        steps.append(step)
    if not steps:
        steps = [{"step_id": 1, "source": "system", "message": "Agent stopped before recording messages."}]
    trajectory = Trajectory.model_validate({"schema_version": "ATIF-v1.8", "session_id": logs.parent.name,
        "agent": {"name": "zuse", "version": version, "model_name": model}, "steps": steps,
        "notes": "Native Pi messages; requests.jsonl also retains effective prompts and compaction/model requests."})
    # Harbor 0.28 also reads this with the platform's default encoding. ASCII JSON is
    # lossless and keeps Unicode model/tool text readable on Windows cp1252 controllers.
    (logs / "trajectory.json").write_text(json.dumps(trajectory.model_dump(mode="json", exclude_none=True), ensure_ascii=True, indent=2), encoding="utf-8")
