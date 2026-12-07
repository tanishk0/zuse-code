import type { Review } from "../../../types";

export function ReviewDiff({
  review,
  patch,
  selected,
  setSelected,
}: {
  review: Review;
  patch: string;
  selected: number;
  setSelected: (index: number) => void;
}) {
  const sections = patch.split(/(?=^diff --git )/m).filter(Boolean);
  const lines = (sections[selected] ?? "").split("\n");
  return (
    <>
      {" "}
      <div className="file-list" aria-label="Changed files">
        {review.files.map((file, index) => (
          <button
            key={file.path}
            className={`file-row ${selected === index ? "selected" : ""}`}
            onClick={() => setSelected(index)}
            title={
              file.previousPath
                ? `${file.previousPath} → ${file.path}`
                : file.path
            }
          >
            <span className={`file-status ${file.status[0]}`}>
              {file.status[0]}
            </span>
            <span className="file-path">{file.path}</span>
            <span className="diff-count">
              {file.binary ? (
                "binary"
              ) : (
                <>
                  <span className="addition">+{file.additions ?? 0}</span>{" "}
                  <span className="deletion">−{file.deletions ?? 0}</span>
                </>
              )}
            </span>
          </button>
        ))}
      </div>
      {review.files.length === 0 ? (
        <p className="muted small">
          No changes against the starting repository.
        </p>
      ) : (
        <div className="diff" aria-label="Code diff">
          {lines.slice(0, 2000).map((line, index) => (
            <div
              key={index}
              className={
                line.startsWith("+") && !line.startsWith("+++")
                  ? "diff-add"
                  : line.startsWith("-") && !line.startsWith("---")
                    ? "diff-remove"
                    : line.startsWith("@@")
                      ? "diff-hunk"
                      : ""
              }
            >
              <span className="line-number">{index + 1}</span>
              <code>{line || " "}</code>
            </div>
          ))}
          {lines.length > 2000 && (
            <p className="notice">
              Preview limited to 2,000 lines. Export the complete patch for the
              full diff.
            </p>
          )}
        </div>
      )}
    </>
  );
}
