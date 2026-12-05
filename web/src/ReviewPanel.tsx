// Displays immutable saved diffs and recorded checks, then requires a separate explicit approval of the exact publishing plan.
import { useEffect, useState } from "react";
import { allPages, api, response } from "./api";
import { Icon } from "./icons";
import { Prose } from "./Timeline";
import {
  busyPublication,
  type Installation,
  type Publication,
  type Review,
  type Session,
} from "./types";

export function ReviewPanel({
  session,
  disabled,
  publications,
  refreshed,
  close,
}: {
  session: Session;
  disabled: boolean;
  publications: Publication[];
  refreshed: () => void;
  close: () => void;
}) {
  const [review, setReview] = useState<Review>(),
    [patch, setPatch] = useState(""),
    [selected, setSelected] = useState(0);
  const [error, setError] = useState(""),
    [busy, setBusy] = useState(""),
    [preparing, setPreparing] = useState(false);
  const [installations, setInstallations] = useState<Installation[]>([]),
    [installation, setInstallation] = useState(
      String(session.repository?.installationId ?? ""),
    );
  const [mode, setMode] = useState("direct"),
    [forkName, setForkName] = useState(
      session.repository?.fullName.split("/")[1] ?? "",
    );
  const [title, setTitle] = useState(session.title),
    [body, setBody] = useState("");
  const [plan, setPlan] = useState<Publication>(),
    [consent, setConsent] = useState(false);
  const source = session.repository,
    stale = review && review.checkpoint_id !== session.checkpoint_id;
  const publishing = publications.some(busyPublication);
  async function load(id: string, signal?: AbortSignal) {
    const [value, content] = await Promise.all([
      api<Review>(`/reviews/${id}`, "GET", undefined, signal),
      response(`/reviews/${id}/patch`, { signal }).then((r) => r.text()),
    ]);
    if (!signal?.aborted) {
      setReview(value);
      setPatch(content);
      setSelected(0);
    }
  }
  useEffect(() => {
    const controller = new AbortController();
    setBusy("Loading review…");
    void api<{ id: string }[]>(
      `/sessions/${session.id}/reviews`,
      "GET",
      undefined,
      controller.signal,
    )
      .then(async (values) => {
        if (values[0]) await load(values[0].id, controller.signal);
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError((e as Error).message);
      })
      .finally(() => {
        if (!controller.signal.aborted) setBusy("");
      });
    return () => controller.abort();
  }, [session.id]);
  useEffect(() => {
    if (!preparing || !source) return;
    const controller = new AbortController();
    void allPages<Installation>(
      "/github/installations",
      "installations",
      controller.signal,
    )
      .then((values) => {
        setInstallations(values);
        setInstallation((old) => old || String(values[0]?.id ?? ""));
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError((e as Error).message);
      });
    return () => controller.abort();
  }, [preparing, source?.fullName]);
  async function action(label: string, operation: () => Promise<void>) {
    setBusy(label);
    setError("");
    try {
      await operation();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy("");
    }
  }
  async function build() {
    await action("Saving review…", async () => {
      const value = await api<Review>(
        `/sessions/${session.id}/reviews`,
        "POST",
      );
      await load(value.id);
      setPlan(undefined);
      setPreparing(false);
      setConsent(false);
      refreshed();
    });
  }
  async function download() {
    if (!review) return;
    await action("Exporting…", async () => {
      const blob = await (await response(`/reviews/${review.id}/patch`)).blob(),
        url = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `zuse-${review.id}.patch`;
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    });
  }
  const sections = patch.split(/(?=^diff --git )/m).filter(Boolean),
    lines = (sections[selected] ?? "").split("\n");
  const currentPlan = plan
    ? (publications.find((p) => p.id === plan.id) ?? plan)
    : undefined;
  const visiblePublications = publications.filter(
    (p) => p.status !== "awaiting_approval",
  );
  const noChanges =
    !review?.files.length &&
    !publications.some((p) => p.status === "succeeded");
  return (
    <aside className="review-panel" aria-label="Review changes">
      <div className="panel-heading">
        <div>
          <strong>Review changes</strong>
          <p className="muted small">Saved workspace · read only</p>
        </div>
        <button
          className="icon-button"
          aria-label="Close review"
          onClick={close}
        >
          <Icon name="close" />
        </button>
      </div>
      <div className="review-scroll">
        <div className="row spread">
          <button
            className="quiet"
            disabled={disabled || !!busy}
            onClick={() => {
              void build();
            }}
          >
            {review ? "Refresh review" : "Generate review"}
          </button>
          <button
            className="quiet"
            disabled={!review || !!busy}
            onClick={() => {
              void download();
            }}
          >
            <Icon name="download" />
            Export patch
          </button>
        </div>
        {busy && (
          <p role="status" className="muted small">
            {busy}
          </p>
        )}
        {error && (
          <p role="alert" className="notice error">
            {error}
          </p>
        )}
        {!review && !busy && (
          <div className="empty-panel">
            <Icon name="branch" size={26} />
            <h3>Your changes, before they ship.</h3>
            <p>
              Generate a review to compare saved files against the starting
              repository.
            </p>
          </div>
        )}
        {review && (
          <>
            {stale && (
              <p className="notice">
                Newer saved work is available. Refresh this review before
                approving a new publication.
              </p>
            )}
            {disabled && (
              <p className="notice">
                Wait for the active run to finish before generating or approving
                a review.
              </p>
            )}
            <div className="review-summary">
              <p>{review.summary}</p>
              <span className="muted small mono">
                Revision {review.revision.slice(0, 12)}
              </span>
            </div>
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
                    Preview limited to 2,000 lines. Export the complete patch
                    for the full diff.
                  </p>
                )}
              </div>
            )}
            {review.agentReport && (
              <details className="report">
                <summary>Agent summary</summary>
                <Prose text={review.agentReport} />
              </details>
            )}
            <details className="report">
              <summary>
                Recorded commands & results{" "}
                <span className="muted">
                  ({review.verification.commands.length})
                </span>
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
            {!source && (
              <p className="notice">
                This is a development workspace. Export a patch; GitHub
                publishing requires a repository-backed session.
              </p>
            )}
            {source && !preparing && !currentPlan && (
              <button
                className="primary full"
                disabled={
                  disabled || !!busy || !!stale || noChanges || publishing
                }
                onClick={() => {
                  setPreparing(true);
                  setBody(review.summary);
                }}
              >
                {publications.some((p) => p.pr_url)
                  ? "Prepare PR update"
                  : "Prepare pull request"}
              </button>
            )}
            {preparing && !currentPlan && (
              <form
                className="publish-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  void action("Checking destination…", async () => {
                    setPlan(
                      await api<Publication>(
                        `/reviews/${review.id}/publish-plan`,
                        "POST",
                        {
                          mode,
                          installationId: Number(installation),
                          ...(mode === "fork" ? { forkName } : {}),
                          title,
                          body,
                        },
                      ),
                    );
                    setConsent(false);
                  });
                }}
              >
                <h3>Prepare pull request</h3>
                <label>
                  Publish through
                  <select
                    value={mode}
                    onChange={(e) => setMode(e.target.value)}
                  >
                    <option value="direct">Repository task branch</option>
                    <option value="fork">My fork</option>
                  </select>
                </label>
                <label>
                  Destination account
                  <select
                    value={installation}
                    onChange={(e) => setInstallation(e.target.value)}
                    required
                  >
                    <option value="">Select connected account</option>
                    {installations.map((i) => (
                      <option value={i.id} key={i.id}>
                        {i.account}
                      </option>
                    ))}
                  </select>
                </label>
                {mode === "fork" && (
                  <label>
                    Fork repository name
                    <input
                      value={forkName}
                      onChange={(e) => setForkName(e.target.value)}
                      required
                      maxLength={100}
                      pattern="[A-Za-z0-9_.-]+"
                    />
                  </label>
                )}
                <label>
                  PR title
                  <input
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    required
                    maxLength={200}
                  />
                </label>
                <label>
                  Description
                  <textarea
                    rows={4}
                    value={body}
                    onChange={(e) => setBody(e.target.value)}
                    maxLength={10000}
                  />
                </label>
                <div className="row">
                  <button
                    className="primary"
                    disabled={disabled || !!busy || !!stale || publishing}
                  >
                    Review publishing plan
                  </button>
                  <button
                    type="button"
                    className="quiet"
                    onClick={() => setPreparing(false)}
                  >
                    Cancel
                  </button>
                </div>
              </form>
            )}
            {currentPlan && currentPlan.status === "awaiting_approval" && (
              <div className="approval" aria-label="Publishing approval">
                <h3>Approve this revision</h3>
                <p className="muted small">
                  This action writes to GitHub. Later edits require a new
                  approval.
                </p>
                <dl>
                  <dt>Revision</dt>
                  <dd className="mono">{review.revision.slice(0, 12)}</dd>
                  <dt>Destination</dt>
                  <dd>{currentPlan.plan.destination}</dd>
                  <dt>Task branch</dt>
                  <dd className="mono">{currentPlan.plan.branch}</dd>
                  <dt>Base</dt>
                  <dd>
                    {currentPlan.plan.upstream} · {currentPlan.plan.baseBranch}
                  </dd>
                  <dt>Branch revision</dt>
                  <dd className="mono">
                    {currentPlan.plan.expectedHead?.slice(0, 12) ??
                      "New task branch"}
                  </dd>
                  <dt>PR title</dt>
                  <dd>{currentPlan.plan.title}</dd>
                </dl>
                <details>
                  <summary>PR description</summary>
                  <pre>{currentPlan.plan.body}</pre>
                </details>
                {currentPlan.plan.workflows && (
                  <p className="notice">
                    This revision changes GitHub workflows and requires workflow
                    write permission.
                  </p>
                )}
                {currentPlan.plan.createFork && (
                  <label className="checkbox">
                    <input
                      type="checkbox"
                      checked={consent}
                      onChange={(e) => setConsent(e.target.checked)}
                    />
                    Create {currentPlan.plan.destination} as a fork in my GitHub
                    account.
                  </label>
                )}
                <div className="row">
                  <button
                    className="primary"
                    disabled={
                      disabled ||
                      !!busy ||
                      !!stale ||
                      publishing ||
                      (currentPlan.plan.createFork && !consent)
                    }
                    onClick={() => {
                      void action("Submitting approval…", async () => {
                        await api(
                          `/publications/${currentPlan.id}/approve`,
                          "POST",
                          {
                            approvalHash: currentPlan.approval_hash,
                            approveFork: consent,
                          },
                        );
                        setPlan({ ...currentPlan, status: "queued" });
                        refreshed();
                      });
                    }}
                  >
                    Approve &{" "}
                    {publications.some((p) => p.pr_url)
                      ? "update PR"
                      : "create PR"}
                  </button>
                  <button
                    className="quiet"
                    onClick={() => {
                      setPlan(undefined);
                      setPreparing(true);
                    }}
                  >
                    Edit plan
                  </button>
                </div>
              </div>
            )}
          </>
        )}
        {visiblePublications.length > 0 && (
          <div className="publications">
            <h3>Publishing activity</h3>
            {visiblePublications.slice(0, 8).map((publication) => (
              <div key={publication.id} className="publication">
                <div className="row spread">
                  <span className="small">
                    <span
                      className={`status-dot ${publication.status === "succeeded" ? "completed" : publication.status}`}
                    />
                    {publication.status === "succeeded"
                      ? "Published"
                      : publication.status}
                  </span>
                  {publication.pr_url && (
                    <a
                      href={publication.pr_url}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      Open PR ↗
                    </a>
                  )}
                </div>
                <p className="muted small">{publication.plan.destination}</p>
                {publication.error && (
                  <p className="notice error">{publication.error}</p>
                )}
                {publication.status === "failed" && (
                  <button
                    className="quiet"
                    disabled={!!busy || publishing}
                    onClick={() => {
                      void action(
                        "Retrying approved publication…",
                        async () => {
                          await api(
                            `/publications/${publication.id}/retry`,
                            "POST",
                            {
                              approvalHash: publication.approval_hash,
                              approveFork: publication.plan.createFork,
                            },
                          );
                          refreshed();
                        },
                      );
                    }}
                  >
                    Retry approved revision
                  </button>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </aside>
  );
}
