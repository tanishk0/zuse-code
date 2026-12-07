import type { Usage } from "../../types";

export function UsageDetails({ usage }: { usage: Usage }) {
  const format = (value: number) => value.toLocaleString();
  return (
    <>
      <p className="muted">Your allowance is shared across all sessions.</p>
      {(["hourly", "weekly"] as const).map((period) => (
        <div className="usage-period" key={period}>
          <div className="row spread">
            <strong>{period === "hourly" ? "This hour" : "This week"}</strong>
            <span>
              {format(usage.tokens[period])} /{" "}
              {format(usage.tokens[`${period}Limit`])}
            </span>
          </div>
          <progress
            value={usage.tokens[period]}
            max={usage.tokens[`${period}Limit`]}
          />
          <p className="muted small">
            {format(usage.tokens[`${period}Remaining`])} tokens remaining ·
            Resets {new Date(usage.resets[period]).toLocaleString()}
          </p>
        </div>
      ))}
      <p className="muted small">
        Saved storage: {(usage.storedBytes / 1024 / 1024).toFixed(1)} MB
      </p>
      <p className="notice">{usage.accounting}</p>
    </>
  );
}
