// Converts Pi activity into Zuse events, bounds displayed tool text and provides API-key redaction.
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";

export type RunStatus = "completed" | "failed" | "cancelled" | "timed_out" | "waiting_for_user";
export type AgentEvent =
  | { type: "run.started" }
  | { type: "model.retry"; text: string }
  | { type: "assistant.delta"; text: string }
  | { type: "tool.started"; id: string; name: string; target?: string }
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

// Persist a short display target, never the full argument object, stdin or edit contents.
export function toolTarget(name: string, input: unknown): string | undefined {
  if (!input || typeof input !== "object") return;
  const args = input as Record<string, unknown>;
  const field = (key: string) => {
    const value = args[key];
    if (typeof value !== "string" || /[\r\n]|bearer\s|(?:token|password|secret|api[_-]?key)\s*[:=]/i.test(value)) return "";
    return value.trim().replace(/[\u0000-\u001f\u202a-\u202e\u2066-\u2069]/g, "").slice(0, 160);
  };
  const path = field("path").replace(/^(?:\/workspace\/|\.\/)/, "");
  switch (name) {
    case "downloadAsset": return field("file") || path || undefined;
    case "read": case "write": case "edit": case "ls":
      return path || undefined;
    case "grep": case "find":
      return [field("pattern"), path && path !== "." ? path : ""].filter(Boolean).join(" in ") || undefined;
    case "preparePullRequest": return args.push === true ? "direct push" : "pull request";
    case "webSearch": return field("query") || undefined;
    case "browser_open": case "webFetch": {
      const url = field("url");
      if (!URL.canParse(url)) return;
      const { host, pathname, protocol } = new URL(url);
      if (protocol === "http:" || protocol === "https:") return name === "browser_open" ? pathname : host;
      return;
    }
    case "exec_command": case "bash": {
      // Keep known command shapes. Omit arbitrary arguments, pipes and environment values.
      const command = field(name === "bash" ? "command" : "cmd").replace(/^cd [./\w-]+\s*&&\s*/, "");
      const match = command.match(/^(?:(?:npx )?playwright (?:test|screenshot|show-report)|(?:npm|pnpm|yarn|bun) (?:run [\w:.-]+|test|install|ci|start|build|dev)|git (?:status|diff|log|show)|(?:node|python3?|pytest|tsc|vitest|curl|ls|rg|grep|cat|mkdir|pwd))(?=\s|$)/);
      if (!match) return;
      const file = command.match(/\s([\w./-]+\.(?:png|jpe?g|[cm]?[jt]sx?|py))$/i);
      return match[0] + (file && !command.includes(" --") && !/[;&|<>]/.test(command) ? " " + file[1] : "");
    }
  }
}

export function mapPiEvent(event: AgentSessionEvent): AgentEvent | undefined {
  switch (event.type) {
    case "message_update":
      if (event.assistantMessageEvent.type === "text_delta") {
        return { type: "assistant.delta", text: event.assistantMessageEvent.delta };
      }
      return;
    case "tool_execution_start":
      return { type: "tool.started", id: event.toolCallId, name: event.toolName, target: toolTarget(event.toolName, event.args) };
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
