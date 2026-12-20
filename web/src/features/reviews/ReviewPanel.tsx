// Displays immutable saved diffs and recorded checks, then requires a separate explicit approval of the exact publishing plan.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { allPages, api, response } from "../../lib/api";
import { usePreferences } from "../settings/preferences";
import { Icon } from "../../components/Icon";
import { ReviewDiff } from "./components/ReviewDiff";
import { ReviewReports } from "./components/ReviewReports";
import {
  busyPublication,
  type Installation,
  type Publication,
  type Review,
  type Session,
} from "../../types";

export function ReviewPanel({
  session,
  onLoaded,
  disabled,
  publications,
  preparing,
  setPreparing,
  refreshed,
  close,
}: {
  session: Session;
  onLoaded: (value: Review) => void;
  disabled: boolean;
  publications: Publication[];
  preparing: boolean;
  setPreparing: (value: boolean) => void;
  refreshed: () => void;
  close: () => void;
}) {
  const { settings } = usePreferences();
  const [review, setReview] = useState<Review>(),
    [patch, setPatch] = useState(""),
    [selected, setSelected] = useState(0);
  const [error, setError] = useState(""),
    [busy, setBusy] = useState("Loading changes…");
  const [copied, setCopied] = useState(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  const panel = useRef<HTMLElement>(null);
  const scroll = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const pane = panel.current!;
    const trigger = pane.parentElement?.querySelector<HTMLElement>(
      '[aria-expanded="true"][aria-controls="review-panel"]',
    );
    pane.focus({ preventScroll: true });
    return () => {
      if (pane.contains(document.activeElement))
        trigger?.focus({ preventScroll: true });
    };
  }, [preparing]);
  const published = publications.find((p) => p.pr_url);
  const previous = published?.plan;
  const [installations, setInstallations] = useState<Installation[]>([]),
    [installation, setInstallation] = useState(
      String(
        previous?.installationId ?? session.repository?.installationId ?? "",
      ),
    );
  const [push, setPush] = useState(false);
  const [mode, setMode] = useState(previous?.mode ?? "direct"),
    [forkName, setForkName] = useState(
      (previous?.destination ?? session.repository?.fullName)?.split("/")[1] ??
        "",
    );
  const [title, setTitle] = useState(session.title),
    [body, setBody] = useState("");
  const [plan, setPlan] = useState<Publication>(),
    [consent, setConsent] = useState(false);
  const source = session.repository,
    stale = review && review.checkpoint_id !== session.checkpoint_id;
  const publishing = publications.some(busyPublication);
  async function load(value: Review, signal?: AbortSignal) {
    const content = await (
      await response(`/reviews/${value.id}/patch`, { signal })
    ).text();
    if (!signal?.aborted) {
      setReview(value);
      onLoaded(value);
      setPatch(content);
      setSelected(0);
      setPlan(undefined);
      setConsent(false);
      // Reopen the user's edited text on the same review, never its approval.
      const latest = publications[0];
      const saved = latest?.review_id === value.id ? latest.plan : undefined;
      const draft = saved ?? value.draft ?? previous;
      setPush(draft?.push === true);
      const target = saved?.push ? previous : (saved ?? previous);
      if (target) {
        setMode(target.mode);
        setInstallation(String(target.installationId));
        setForkName(target.destination.split("/")[1] ?? "");
      }
      setTitle(draft?.title ?? session.title);
      const description =
        draft?.body.replace(/\n\n<!-- zuse-session:[\da-f-]+ -->$/, "") ??
        value.summary;
      const issue = source?.issueNumber;
      const suffix =
        issue &&
        !saved &&
        (!previous || value.draft) &&
        !new RegExp(`#${issue}\\b`).test(description)
          ? `\n\nFixes #${issue}`
          : "";
      setBody(
        description.length + suffix.length > 10000
          ? description
          : description + suffix,
      );
    }
  }
  useEffect(() => {
    // Loading a review or polling GitHub must not take focus from the chat.
    if (document.activeElement === document.body)
      panel.current?.focus({ preventScroll: true });
    const alert = scroll.current?.querySelector<HTMLElement>('[role="alert"]');
    if (alert) alert.scrollIntoView({ block: "nearest" });
    else scroll.current?.scrollTo(0, 0);
  }, [preparing, review?.id, plan?.status, error]);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    void api<{ id: string; checkpoint_id: string }[]>(
      `/sessions/${session.id}/reviews`,
      "GET",
      undefined,
      controller.signal,
    )
      .then(async (values) => {
        if (signal.aborted) return;
        const saved = values.find(
          (v) => v.checkpoint_id === session.checkpoint_id,
        );
        setBusy(saved ? "Loading changes…" : "Comparing saved files…");
        const value = saved
          ? await api<Review>(`/reviews/${saved.id}`, "GET", undefined, signal)
          : await api<Review>(
              `/sessions/${session.id}/reviews`,
              "POST",
              undefined,
              signal,
            );
        if (!signal.aborted) await load(value, signal);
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
    if (!preparing || !source || !review) return;
    const controller = new AbortController();
    void allPages<Installation>(
      "/github/installations",
      "installations",
      controller.signal,
    )
      .then((values) => {
        setInstallations(values);
        setInstallation((old) =>
          values.some((v) => String(v.id) === old)
            ? old
            : String(values[0]?.id ?? ""),
        );
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError((e as Error).message);
      });
    return () => controller.abort();
  }, [preparing, source?.fullName, review?.id]);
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
      await load(value);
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
  // Polling can still show an unapproved plan immediately after a successful POST.
  const currentPlan =
    plan &&
    (publications.find(
      (p) => p.id === plan.id && p.status !== "awaiting_approval",
    ) ??
      plan);
  const visiblePublications = publications.filter(
    (p) => p.status !== "awaiting_approval",
  );
  const noChanges = !review?.files.length && !published;
  return (
    <aside
      id="review-panel"
      onKeyDown={(event) => {
        if (event.key === "Escape" && !event.defaultPrevented) close();
      }}
      ref={panel}
      tabIndex={-1}
      className="review-panel"
      aria-label="Review changes"
    >
      <div className="panel-heading">
        <Icon name={preparing ? "pull" : "panel"} size={20} />
        <div className="grow">
          <strong>
            {preparing
              ? push
                ? "Push to base branch"
                : previous
                  ? "Publish pull request"
                  : "Create pull request"
              : "Review changes"}
          </strong>
          {source && (
            <p className="muted small mono">
              {source.fullName} · {source.baseBranch}
              {!push &&
                " ← " +
                  (currentPlan?.plan.branch ??
                    previous?.branch ??
                    source.taskBranch)}
            </p>
          )}
        </div>
        <button
          className="icon-button"
          aria-label="Close review"
          onClick={close}
        >
          <Icon name="close" />
        </button>
      </div>
      <div className="review-scroll" ref={scroll}>
        <div className="review-toolbar row spread">
          {((!review && !busy) || stale) && (
            <button
              className="quiet"
              disabled={disabled || !!busy}
              onClick={() => {
                void build();
              }}
            >
              {review ? "Refresh review" : "Retry"}
            </button>
          )}
          {!review && busy && (
            <span role="status" className="muted small">
              {busy}
            </span>
          )}
          {review && !stale && (
            <span className="muted small mono">
              Revision {review.revision.slice(0, 12)}
            </span>
          )}
          <div className="row">
            <button
              className="icon-button"
              aria-label={copied ? "Patch copied" : "Copy patch"}
              title="Copy patch"
              disabled={!review || !!busy}
              onClick={() =>
                void action("Copying patch…", async () => {
                  await navigator.clipboard.writeText(patch);
                  setCopied(true);
                })
              }
            >
              <Icon name={copied ? "check" : "copy"} />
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
        </div>
        {review && busy && (
          <p role="status" className="muted small">
            {busy}
          </p>
        )}
        {error && (
          <p role="alert" tabIndex={-1} className="notice error">
            {error}
          </p>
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
            <details className="review-summary" open={!preparing || noChanges}>
              <summary>{review.summary}</summary>
              <ReviewDiff
                review={review}
                patch={patch}
                selected={selected}
                setSelected={setSelected}
              />
            </details>
            <ReviewReports review={review} />
            {!source && (
              <p className="notice">
                You can export a patch here. Creating a PR requires a GitHub
                repository.
              </p>
            )}
            {source && !preparing && (
              <button
                className="primary full"
                disabled={
                  disabled || !!busy || !!stale || noChanges || publishing
                }
                onClick={() => {
                  if (currentPlan?.status !== "awaiting_approval")
                    setPlan(undefined);
                  setPreparing(true);
                }}
              >
                {publications.some((p) => p.pr_url)
                  ? "Prepare GitHub changes"
                  : "Prepare pull request"}
              </button>
            )}
            {preparing && !noChanges && !currentPlan && !publishing && (
              <form
                className="publish-form"
                onSubmit={(e) => {
                  e.preventDefault();
                  if (
                    disabled ||
                    busy ||
                    stale ||
                    publishing ||
                    !title.trim() ||
                    !installations.some((i) => String(i.id) === installation)
                  )
                    return;
                  void action("Checking destination…", async () => {
                    setPlan(
                      await api<Publication>(
                        `/reviews/${review.id}/publish-plan`,
                        "POST",
                        {
                          mode: push ? "direct" : mode,
                          ...(push
                            ? { push: true }
                            : settings.draftPR && { draft: true }),
                          installationId: Number(installation),
                          ...(!push && mode === "fork" ? { forkName } : {}),
                          title,
                          body,
                        },
                      ),
                    );
                    setConsent(false);
                  });
                }}
              >
                <label>
                  Publish as
                  <select
                    value={push ? "push" : "pr"}
                    onChange={(e) => setPush(e.target.value === "push")}
                  >
                    <option value="pr">Pull request</option>
                    <option value="push">
                      Direct push to {source?.baseBranch}
                    </option>
                  </select>
                </label>
                <div className="publish-target">
                  <label>
                    Publish through
                    <select
                      value={push ? "push" : mode}
                      disabled={push || !!previous}
                      onChange={(e) => setMode(e.target.value)}
                    >
                      {push && (
                        <option value="push">Repository base branch</option>
                      )}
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
                </div>
                {!installation && !installations.length && (
                  <p className="muted small">
                    Select a connected GitHub account to publish.{" "}
                    <a href="/github/connect" target="_blank" rel="noreferrer">
                      Connect GitHub ↗
                    </a>
                  </p>
                )}
                {!push && mode === "fork" && (
                  <label>
                    Fork repository name
                    <input
                      value={forkName}
                      disabled={!!previous}
                      onChange={(e) => setForkName(e.target.value)}
                      required
                      maxLength={100}
                      pattern="[A-Za-z0-9_.\-]+"
                    />
                  </label>
                )}
                <label>
                  {push ? "Commit title" : "PR title"}
                  <input
                    value={title}
                    onChange={(e) => setTitle(e.target.value)}
                    required
                    maxLength={200}
                  />
                </label>
                <label>
                  {push ? "Commit description" : "Description"}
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
                    disabled={
                      disabled ||
                      !!busy ||
                      !!stale ||
                      publishing ||
                      !title.trim() ||
                      !installation ||
                      !installations.length
                    }
                  >
                    {push ? "Review push" : "Review PR"}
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
            {preparing && currentPlan?.status === "awaiting_approval" && (
              <div className="approval" aria-label="Publishing approval">
                <h3>Confirm GitHub changes</h3>
                <p className="muted small">
                  {currentPlan.plan.push
                    ? "This commits the reviewed changes directly to the base branch without a pull request."
                    : currentPlan.plan.expectedHead
                      ? "This updates the open pull request."
                      : currentPlan.plan.draft
                        ? "This opens a draft pull request."
                        : "This opens a new pull request."}
                </p>
                <dl>
                  <dt>Destination</dt>
                  <dd>{currentPlan.plan.destination}</dd>
                  <dt>{currentPlan.plan.push ? "Push to" : "Task branch"}</dt>
                  <dd className="mono">{currentPlan.plan.branch}</dd>
                  <dt>Base</dt>
                  <dd>
                    {currentPlan.plan.upstream} · {currentPlan.plan.baseBranch}
                  </dd>
                  <dt>Current head</dt>
                  <dd className="mono">
                    {currentPlan.plan.expectedHead?.slice(0, 12) ??
                      "New task branch"}
                  </dd>
                  <dt>{currentPlan.plan.push ? "Commit title" : "PR title"}</dt>
                  <dd>{currentPlan.plan.title}</dd>
                </dl>
                <details open>
                  <summary>
                    {currentPlan.plan.push
                      ? "Commit description"
                      : "PR description"}
                  </summary>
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
                    {currentPlan.plan.push
                      ? "push to " + currentPlan.plan.branch
                      : currentPlan.plan.expectedHead
                        ? "update PR"
                        : "create PR"}
                  </button>
                  <button
                    className="quiet"
                    disabled={!!busy}
                    onClick={() => {
                      setPlan(undefined);
                      setPreparing(true);
                    }}
                  >
                    Edit PR
                  </button>
                </div>
              </div>
            )}
          </>
        )}
        {currentPlan?.status === "queued" && !publishing && (
          <p role="status" className="small">
            Queued for GitHub…
          </p>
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
                      ? publication.plan.push
                        ? "Pushed to " + publication.plan.branch
                        : "Published"
                      : publication.status}
                  </span>
                  {publication.pr_url && publication.id === published?.id && (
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
                {publication.status === "failed" &&
                  (/pull request.*closed|prepare a new plan|remote .*branch changed/i.test(
                    publication.error ?? "",
                  ) ? (
                    <button
                      className="quiet"
                      disabled={
                        disabled || !!busy || publishing || !!stale || noChanges
                      }
                      onClick={() => {
                        setPlan(undefined);
                        setConsent(false);
                        setPreparing(true);
                        scroll.current?.scrollTo(0, 0);
                      }}
                    >
                      Prepare new plan
                    </button>
                  ) : (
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
                  ))}
              </div>
            ))}
          </div>
        )}
      </div>
    </aside>
  );
}
