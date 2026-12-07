import { Prose } from "../../../components/Prose";
import type { Review } from "../../../types";

export function ReviewReports({ review }: { review: Review }) {
  return (
    <>
      {" "}
      {review.agentReport && (
        <details className="report">
          <summary>Agent summary</summary>
          <Prose text={review.agentReport} />
        </details>
      )}
      <details className="report">
        <summary>
          Recorded commands & results{" "}
          <span className="muted">({review.verification.commands.length})</span>
        </summary>
        <p className="muted small">{review.verification.note}</p>
        {review.verification.commands.map((command, index) => (
          <details className="tool" key={index}>
            <summary>
              <span
                className={`status-dot ${command.toolError ? "failed" : "completed"}`}
              />
              <code>{command.command}</code>
            </summary>
            <pre>{command.output || "No output recorded."}</pre>
          </details>
        ))}
        {!review.verification.commands.length && (
          <p className="muted">
            No shell commands were recorded for this saved review.
          </p>
        )}
      </details>
    </>
  );
}
