// Renders only user-facing persisted text and collapsible tool results, with durable clarification answers.
import { Prose } from "../../components/Prose";
import { Brand } from "../../components/Brand";
import type { Activity, Question, Run } from "../../types";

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
      {runs.map((run) => {
        const answered = questions.find(
          (q) => q.run_id === run.continuation_of,
        );
        const timeline = items(events[run.id] ?? []);
        return (
          <section className="turn" key={run.id} aria-label="Conversation turn">
            <div className="message user-message">
              <span className="speaker">You</span>
              {!!run.image_count && (
                <span className="muted small">
                  {" "}
                  · {run.image_count}{" "}
                  {run.image_count === 1 ? "image" : "images"}
                </span>
              )}
              <p>{run.answer ?? answered?.answer ?? run.instruction}</p>
            </div>
            <div className="message agent-message">
              <span className="speaker">
                <Brand iconOnly className="agent-mark" />
                Zuse{" "}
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
              {run.question ? (
                <p className="muted">{run.question}</p>
              ) : (
                questions
                  .filter((q) => q.run_id === run.id && q.status !== "pending")
                  .map((q) => (
                    <p className="muted" key={q.id}>
                      {q.question}
                    </p>
                  ))
              )}
            </div>
          </section>
        );
      })}
    </>
  );
}
