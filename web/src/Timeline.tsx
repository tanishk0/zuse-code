// Renders only user-facing persisted text and collapsible tool results, with durable clarification answers.
import Markdown from "react-markdown";
import type { Activity, Question, Run } from "./types";

export function Prose({ text }: { text: string }) {
  return (
    <div className="prose">
      <Markdown
        skipHtml
        components={{
          a: ({ href, children }) => (
            <a href={href} target="_blank" rel="noopener noreferrer">
              {children}
            </a>
          ),
          img: ({ alt }) => (
            <span className="muted">[Image: {alt ?? "attachment"}]</span>
          ),
        }}
      >
        {text}
      </Markdown>
    </div>
  );
}
interface TextItem {
  kind: "text";
  key: string;
  text: string;
}
interface ToolItem {
  kind: "tool";
  key: string;
  name: string;
  text: string;
  done: boolean;
  error: boolean;
}
function items(events: Activity[]) {
  const result: (TextItem | ToolItem)[] = [],
    tools = new Map<string, ToolItem>();
  for (const event of events) {
    const value = event.payload;
    if (event.type === "assistant.delta") {
      const last = result.at(-1);
      if (last?.kind === "text") last.text += value.text ?? "";
      else
        result.push({
          kind: "text",
          key: event.sequence,
          text: value.text ?? "",
        });
    } else if (event.type.startsWith("tool.") && value.id) {
      let tool = tools.get(value.id);
      if (!tool) {
        tool = {
          kind: "tool",
          key: value.id,
          name: value.name ?? "Tool",
          text: "",
          done: false,
          error: false,
        };
        tools.set(value.id, tool);
        result.push(tool);
      }
      if (value.text) tool.text = value.text;
      if (value.name) tool.name = value.name;
      if (event.type === "tool.completed") {
        tool.done = true;
        tool.error = value.isError ?? false;
      }
    }
  }
  return result;
}
export function Timeline({
  runs,
  events,
  questions,
}: {
  runs: Run[];
  events: Record<string, Activity[]>;
  questions: Question[];
}) {
  return (
    <>
      {runs.length === 100 && (
        <p className="notice">
          Showing the latest 100 turns. The agent retains its saved session
          memory.
        </p>
      )}
      {runs.map((run) => {
        const answered = questions.find(
          (q) => q.run_id === run.continuation_of,
        );
        const timeline = items(events[run.id] ?? []);
        return (
          <section className="turn" key={run.id} aria-label="Conversation turn">
            <div className="message user-message">
              <span className="speaker">You</span>
              <p>{answered?.answer ?? run.instruction}</p>
            </div>
            <div className="message agent-message">
              <span className="speaker">
                <span className="agent-mark">z</span>Zuse{" "}
                <span className="muted small">
                  {run.status.replaceAll("_", " ")}
                </span>
              </span>
              {!events[run.id] && <p className="muted">Loading activity…</p>}
              {timeline.map((item) =>
                item.kind === "text" ? (
                  <Prose key={item.key} text={item.text} />
                ) : (
                  <details className="tool" key={item.key}>
                    <summary>
                      <span
                        className={`status-dot ${item.error ? "failed" : item.done ? "completed" : "running"}`}
                      />
                      <code>{item.name}</code>
                      <span className="muted small">
                        {item.error
                          ? "Failed"
                          : item.done
                            ? "Finished"
                            : ["queued", "running"].includes(run.status)
                              ? "Running"
                              : "Interrupted"}
                      </span>
                    </summary>
                    <pre>{item.text || "No output recorded."}</pre>
                  </details>
                ),
              )}
              {run.error && <p className="notice error">{run.error}</p>}
              {run.status === "timed_out" && (
                <p className="notice">
                  A connection or operation timed out. Send a follow-up to
                  continue from the last saved workspace.
                </p>
              )}
              {run.status === "cancelled" && (
                <p className="muted small">
                  Stopped. Saved work remains available.
                </p>
              )}
              {questions
                .filter((q) => q.run_id === run.id && q.status !== "pending")
                .map((q) => (
                  <p className="muted" key={q.id}>
                    {q.question}
                  </p>
                ))}
            </div>
          </section>
        );
      })}
    </>
  );
}
