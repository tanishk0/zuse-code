// Renders only user-facing persisted text and collapsible tool results, with durable clarification answers.
import { usageMessage } from "../../lib/api";
import { Prose } from "../../components/Prose";
import { Icon } from "../../components/Icon";
import { activeRun, type Activity, type Question, type Run } from "../../types";
import { ActivityLine, type ToolItem } from "./components/ActivityLine";

interface TextItem {
  kind: "text";
  key: string;
  text: string;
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
      if (value.target) tool.target = value.target;
      if (event.type === "tool.completed") {
        tool.done = true;
        tool.error = value.isError ?? false;
      }
    }
  }
  return result;
}
export function Timeline({
  connection,
  runs,
  events,
  questions,
  copy,
  edit,
  showUsage,
}: {
  connection: string;
  runs: Run[];
  events: Record<string, Activity[]>;
  questions: Question[];
  copy: (text: string) => void;
  edit?: (text: string) => void;
  showUsage: () => void;
}) {
  return (
    <>
      {runs.map((run) => {
        const answered = questions.find(
          (q) => q.run_id === run.continuation_of,
        );
        const prompt = run.answer ?? answered?.answer ?? run.instruction;
        const activity = events[run.id] ?? [];
        const timeline = items(activity);
        const tools = timeline.filter((item) => item.kind === "tool");
        const messages = timeline
          .filter((item) => item.kind === "text")
          .map((item) => <Prose key={item.key} text={item.text} />);
        // Keep live activity at the bottom. Once settled, leave the final answer last.
        if (activeRun(run) || tools.length) {
          const index =
            !activeRun(run) && timeline.at(-1)?.kind === "text"
              ? messages.length - 1
              : messages.length;
          messages.splice(
            index,
            0,
            <ActivityLine
              key="activity"
              run={run}
              tools={tools}
              latest={activity.at(-1)}
              connection={connection}
            />,
          );
        }
        return (
          <section className="turn" key={run.id} aria-label="Conversation turn">
            <div className="message user-message">
              <p>{prompt}</p>
              <div className="message-actions">
                {!!run.image_count && (
                  <span>
                    {run.image_count}{" "}
                    {run.image_count === 1 ? "image" : "images"}
                  </span>
                )}
                {run.created_at && (
                  <time dateTime={run.created_at}>
                    {new Date(run.created_at).toLocaleTimeString(undefined, {
                      hour: "2-digit",
                      minute: "2-digit",
                    })}
                  </time>
                )}
                <button
                  className="icon-button"
                  aria-label="Copy message"
                  onClick={() => copy(prompt)}
                >
                  <Icon name="copy" size={14} />
                </button>
                {edit && (
                  <button
                    className="icon-button"
                    aria-label="Edit as follow-up"
                    onClick={() => edit(prompt)}
                  >
                    <Icon name="edit" size={14} />
                  </button>
                )}
              </div>
            </div>
            <div className="message agent-message">
              {!events[run.id] && !activeRun(run) && (
                <p className="muted">Loading activity…</p>
              )}
              {messages}
              {run.error && (
                <div className="notice error">
                  <Icon name="warning" /> {usageMessage(run.error)}{" "}
                  {/quota|allowance|token limit/i.test(run.error) && (
                    <button className="text-button" onClick={showUsage}>
                      Check usage
                    </button>
                  )}
                </div>
              )}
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
