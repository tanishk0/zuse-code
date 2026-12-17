import type { Usage } from "../../types";
export function UsageDetails({ usage }: { usage: Usage }) {
  return (
    <div className="usage-details">
      <p className="muted">Your usage is shared across all sessions.</p>
      {(["hourly", "weekly"] as const).map((period) => {
        const used = usage.percentUsed[period];
        return (
          <div className="usage-period" key={period}>
            <div className="row spread">
              <strong>{period === "hourly" ? "This hour" : "This week"}</strong>
              <span className="muted">{used}% used</span>
            </div>
            <progress aria-label={period + " usage"} value={used} max={100} />
            <p className="muted">
              Resets{" "}
              {new Date(usage.resets[period]).toLocaleString(undefined, {
                dateStyle: "medium",
                timeStyle: "short",
              })}
            </p>
          </div>
        );
      })}
      <div className="row spread">
        <span className="muted">Saved storage</span>
        {(usage.storedBytes / 1024 / 1024).toFixed(1)} MB
      </div>
    </div>
  );
}
