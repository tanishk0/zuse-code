// Converts Pi activity into Zuse events, bounds displayed tool text and provides API-key redaction.
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";

export type RunStatus = "completed" | "failed" | "cancelled" | "timed_out" | "waiting_for_user";
export type AgentEvent =
  | { type: "run.started" }
  | { type: "model.retry"; text: string }
  | { type: "assistant.delta"; text: string }
  | { type: "tool.started"; id: string; name: string }
  | { type: "tool.output"; id: string; text: string }
  | { type: "tool.completed"; id: string; name: string; isError: boolean; text: string }
  | { type: "user.question"; questionId: string; question: string; options: string[] }
  | { type: "run.finished"; status: RunStatus; error?: string };

// Display only text, never thinking blocks, images or arbitrary provider payloads.
function toolText(result: unknown): string {
  if (!result || typeof result !== "object" || !("content" in result) || !Array.isArray(result.content)) return "";
  return result.content.flatMap((part: unknown) => {
    if (part && typeof part === "object" && "type" in part && part.type === "text" &&
        "text" in part && typeof part.text === "string") return [part.text];
    return [];
  }).join("\n").slice(0, 12000);
}

export function mapPiEvent(event: AgentSessionEvent): AgentEvent | undefined {
  switch (event.type) {
    case "message_update":
      if (event.assistantMessageEvent.type === "text_delta") {
        return { type: "assistant.delta", text: event.assistantMessageEvent.delta };
      }
      return;
    case "tool_execution_start":
      return { type: "tool.started", id: event.toolCallId, name: event.toolName };
    case "tool_execution_update":
      return { type: "tool.output", id: event.toolCallId, text: toolText(event.partialResult) };
    case "tool_execution_end":
      return { type: "tool.completed", id: event.toolCallId, name: event.toolName,
        isError: event.isError, text: event.toolName === "askUser" && !event.isError ? "Clarification prepared; saving its workspace checkpoint." : toolText(event.result) };
    default:
      return;
  }
}

export function redact(text: string, secret: string): string {
  return secret ? text.split(secret).join("[REDACTED]") : text;
}
