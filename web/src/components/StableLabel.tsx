// Both labels contribute to intrinsic width; changing loading state cannot move
// adjacent controls. The button supplies its complete accessible name.
export function StableLabel({
  idle,
  busy,
  loading,
}: {
  idle: string;
  busy: string;
  loading: boolean;
}) {
  return (
    <span className="stable-label" aria-hidden="true">
      <span style={{ visibility: loading ? "hidden" : "visible" }}>{idle}</span>
      <span style={{ visibility: loading ? "visible" : "hidden" }}>{busy}</span>
    </span>
  );
}
