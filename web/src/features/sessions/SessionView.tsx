import {
  AttachButton,
  ImagePreviews,
  useChatImages,
} from "./components/ChatImages";
// Coordinates chat, clarification, cancellation and immutable review while preserving the ongoing product session.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { api, response, submitInstruction } from "../../lib/api";
import { Brand } from "../../components/Brand";
import { Icon } from "../../components/Icon";
import { Modal } from "../../components/Modal";
import { ReviewPanel } from "../reviews/ReviewPanel";
import { ReviewSplit } from "../reviews/ReviewSplit";
import { QuestionForm } from "./components/QuestionForm";
import { Timeline } from "./Timeline";
import { useSession } from "./hooks/useSession";
import { Menu } from "../../components/Menu";
import { useTextDraft } from "../settings/preferences";
import { busyPublication, type Review, type Session } from "../../types";

type Version = { id: string; reason: string; created_at: string };

export function SessionView({
  id,
  initialError,
  initialInstruction,
  manage,
  showUsage,
  updated,
}: {
  id: string;
  initialError?: string;
  initialInstruction?: { text: string; images: string[] };
  updated: () => void;
  manage: (session: Session, action: "rename" | "delete") => void;
  showUsage: () => void;
}) {
  const draft = useChatImages();
  const data = useSession(id),
    { session, runs, events, questions, publications, live, refresh } = data;
  const [model, setModel] = useState("Loading model…");
  useEffect(() => {
    // Sessions keep the creation-time model. Workers reload settings for each run.
    const controller = new AbortController();
    const { signal } = controller;
    async function refreshModel() {
      try {
        const choices = await api<{ id: string }[]>(
          "/models",
          "GET",
          undefined,
          signal,
        );
        if (!signal.aborted) setModel(choices[0]?.id ?? "Model unavailable");
      } catch {
        if (!signal.aborted) setModel("Model unavailable");
      }
    }
    void refreshModel();
    const timer = setInterval(refreshModel, 10000);
    window.addEventListener("focus", refreshModel);
    return () => {
      controller.abort();
      clearInterval(timer);
      window.removeEventListener("focus", refreshModel);
    };
  }, []);
  const [reviewedTurn, setReviewedTurn] = useState<string>();
  const [savedReview, setSavedReview] = useState<Review>();
  const [copied, setCopied] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  async function copy(text: string) {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
    } catch {
      setError(
        "Clipboard access is unavailable. Select the text to copy it manually.",
      );
    }
  }
  useEffect(() => {
    if (!session?.checkpoint_id) return;
    const controller = new AbortController();
    const { signal } = controller;
    void (async () => {
      const reviews = await api<Pick<Review, "id" | "checkpoint_id">[]>(
        "/sessions/" + id + "/reviews",
        "GET",
        undefined,
        signal,
      );
      const current = reviews.find(
        (r) => r.checkpoint_id === session.checkpoint_id,
      );
      if (current)
        setSavedReview(
          await api<Review>("/reviews/" + current.id, "GET", undefined, signal),
        );
    })().catch(() => {
      /* Review remains available on demand. */
    });
    return () => controller.abort();
  }, [id, session?.checkpoint_id]);
  const files =
    !live && savedReview?.checkpoint_id === session?.checkpoint_id
      ? savedReview?.files
      : undefined;
  const [instruction, setInstruction] = useTextDraft(id),
    [answer, setAnswer] = useState("");
  const [reviewing, setReviewing] = useState<"changes" | "pr">(),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(initialError ?? ""),
    [stopping, setStopping] = useState(false);
  const [history, setHistory] = useState<{
    expected: string;
    versions: Version[];
  }>();
  const timeline = useRef<HTMLDivElement>(null),
    pinned = useRef(true);
  const anchor = useRef<{ turn: HTMLElement; top: number } | null>(null);
  const question = questions.find((q) => q.status === "pending"),
    last = runs.at(-1);
  useEffect(() => {
    if (initialError) setError(initialError);
  }, [initialError]);
  useEffect(() => {
    if (initialInstruction) {
      setInstruction(initialInstruction.text);
      draft.replace(initialInstruction.images);
    }
  }, [initialInstruction]);
  useLayoutEffect(() => {
    const node = timeline.current;
    const turn = node?.querySelector<HTMLElement>(".turn");
    if (!node || !turn) return;
    const previous = anchor.current;
    // offsetTop rounds fractional line heights before subtracting, which shifts the reading position.
    const top = (element: HTMLElement) =>
      element.getBoundingClientRect().top -
      node.getBoundingClientRect().top +
      node.scrollTop;
    if (previous?.turn.isConnected && !pinned.current)
      node.scrollTop += top(previous.turn) - previous.top;
    anchor.current = { turn, top: top(turn) };
  }, [runs[0]?.id, data.hasOlder]);
  useLayoutEffect(() => {
    if (pinned.current && timeline.current)
      timeline.current.scrollTop = timeline.current.scrollHeight;
  }, [events, runs.length, question?.id, reviewing, savedReview?.id]);
  useEffect(() => {
    setStopping(false);
  }, [live?.id, question?.id]);
  function dismissReview() {
    setReviewing(undefined);
    setReviewedTurn(undefined);
  }
  useEffect(() => {
    if (live) dismissReview();
  }, [live?.id]);
  async function perform(action: () => Promise<void>) {
    setBusy(true);
    setError("");
    try {
      await action();
      refresh();
      updated();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function submit() {
    if (
      busy ||
      draft.reading ||
      (!instruction.trim() && !draft.images.length) ||
      live ||
      question
    )
      return;
    const value = instruction.trim();
    dismissReview();
    await perform(async () => {
      await submitInstruction(id, value, draft.images);
      draft.replace([]);
      setInstruction("");
      pinned.current = true;
    });
  }
  if (!session)
    return (
      <div className="session-loading">
        {data.error ? (
          <p className="notice error" role="alert">
            {data.error}
          </p>
        ) : (
          <p className="muted">Opening workspace…</p>
        )}
      </div>
    );
  const published = publications.find((p) => p.pr_url);
  const latestPublication = publications.find(
    (p) => p.status !== "awaiting_approval",
  );
  const publishing = publications.some(busyPublication);
  const prLabel = published ? "Publish changes" : "Create PR";
  const pushDraft =
    last &&
    events[last.id]
      ?.filter(
        (e) =>
          e.payload.name === "preparePullRequest" && e.type === "tool.started",
      )
      .at(-1)?.payload.target === "direct push";
  const hasDraft =
    last?.status === "completed" &&
    !session.recovery &&
    events[last.id]?.some(
      (e) =>
        e.type === "tool.completed" &&
        e.payload.name === "preparePullRequest" &&
        !e.payload.isError,
    );
  const stats = files?.reduce(
    (sum, f) => ({
      added: sum.added + (f.additions ?? 0),
      removed: sum.removed + (f.deletions ?? 0),
    }),
    { added: 0, removed: 0 },
  );
  const blocked = !!live || !!question || busy || !session.checkpoint_id;
  function openHistory() {
    if (!session) return;
    void perform(async () => {
      const versions = await api<Version[]>("/sessions/" + id + "/checkpoints");
      setHistory({ expected: session.checkpoint_id, versions });
    });
  }
  return (
    <ReviewSplit
      review={
        reviewing && (
          <ReviewPanel
            session={session}
            onLoaded={(review) => {
              setSavedReview(review);
              setReviewedTurn(last?.id);
            }}
            disabled={blocked}
            publications={publications}
            preparing={reviewing === "pr"}
            setPreparing={(value) => setReviewing(value ? "pr" : "changes")}
            refreshed={refresh}
            close={() => setReviewing(undefined)}
          />
        )
      }
    >
      <main className="chat-pane">
        <header className="session-header">
          <div className="session-title">
            <h2 aria-label={session.title}>
              <Menu
                label="Task options"
                className="title-trigger"
                actions={[
                  {
                    label: "Rename",
                    icon: "edit",
                    run: () => manage(session, "rename"),
                  },
                  {
                    label: "Copy link",
                    icon: "copy",
                    run: () => void copy(location.origin + location.pathname),
                  },
                  {
                    label: "History",
                    icon: "history",
                    run: openHistory,
                    disabled: blocked,
                  },
                  {
                    label: "Delete",
                    icon: "trash",
                    danger: true,
                    run: () => manage(session, "delete"),
                  },
                ]}
              >
                <span>{session.title}</span>
                <Icon name="chevron-down" />
              </Menu>
            </h2>
            {session.repository?.issueNumber && (
              <a
                href={`https://github.com/${session.repository.fullName}/issues/${session.repository.issueNumber}`}
                target="_blank"
                rel="noreferrer"
              >
                {" "}
                #{session.repository.issueNumber}
              </a>
            )}
          </div>
          <div className="review-actions">
            <button
              className={`quiet ${reviewing === "changes" ? "selected" : ""}`}
              aria-label="Review"
              aria-controls={reviewing ? "review-panel" : undefined}
              aria-expanded={reviewing === "changes"}
              disabled={blocked && !reviewing}
              onClick={() =>
                setReviewing(reviewing === "changes" ? undefined : "changes")
              }
            >
              <Icon name="panel" />
              Review
              {!!files?.length && stats && (
                <span className="review-count">
                  <span className="addition">+{stats.added}</span>{" "}
                  <span className="deletion">−{stats.removed}</span>
                </span>
              )}
            </button>
            <Menu
              label="Review actions"
              align="right"
              className="quiet review-options"
              disabled={blocked}
              actions={[
                {
                  label: "View full diff",
                  icon: "code",
                  run: () => setReviewing("changes"),
                },
                {
                  label: "Copy patch",
                  icon: "copy",
                  run: () =>
                    void perform(async () => {
                      const review =
                        savedReview?.checkpoint_id === session.checkpoint_id
                          ? savedReview
                          : await api<Review>(
                              "/sessions/" + id + "/reviews",
                              "POST",
                            );
                      setSavedReview(review);
                      await copy(
                        await (
                          await response("/reviews/" + review.id + "/patch")
                        ).text(),
                      );
                    }),
                },
                {
                  label: "Restore checkpoint",
                  icon: "history",
                  run: openHistory,
                },
              ]}
            >
              <Icon name="chevron-down" size={13} />
            </Menu>
          </div>
          {session.repository && (
            <button
              className="primary pr-action"
              aria-controls={reviewing ? "review-panel" : undefined}
              disabled={blocked || publishing}
              aria-expanded={reviewing === "pr"}
              onClick={() =>
                setReviewing(reviewing === "pr" ? undefined : "pr")
              }
            >
              <Icon name="pull" />
              {publishing ? "Publishing…" : prLabel}
            </button>
          )}
        </header>
        {history && (
          <Modal
            title="Restore checkpoint"
            close={() => !busy && setHistory(undefined)}
          >
            <form
              onSubmit={(event) => {
                event.preventDefault();
                const target = new FormData(event.currentTarget).get("target");
                void perform(async () => {
                  await api(`/sessions/${id}/restore`, "POST", {
                    target,
                    expected: history.expected,
                  });
                  setReviewing(undefined);
                  setHistory(undefined);
                });
              }}
            >
              <p>
                Restore the files and agent context together. All runs stay in
                the timeline. Published changes stay on GitHub.
              </p>
              <label>
                Checkpoint
                <select name="target" required defaultValue="">
                  <option value="" disabled>
                    Choose a saved version
                  </option>
                  {history.versions.map((version) => (
                    <option
                      key={version.id}
                      value={version.id}
                      disabled={version.id === history.expected}
                    >
                      {new Date(version.created_at).toLocaleString()} ·{" "}
                      {version.reason}
                      {version.id === history.expected ? " (current)" : ""}
                    </option>
                  ))}
                </select>
              </label>
              {error && (
                <p className="notice error" role="alert">
                  {error}
                </p>
              )}
              <div className="row end">
                <button
                  type="button"
                  className="quiet"
                  disabled={busy}
                  onClick={() => setHistory(undefined)}
                >
                  Cancel
                </button>
                <button className="primary" disabled={busy}>
                  Restore
                </button>
              </div>
            </form>
          </Modal>
        )}
        {data.error && (
          <p className="notice error connection-notice" role="alert">
            {data.error} Your run continues independently of this browser.
          </p>
        )}
        {session.recovery && (
          <p className="notice connection-notice">{session.recovery}</p>
        )}
        <div
          className="timeline"
          ref={timeline}
          onScroll={() => {
            const node = timeline.current;
            if (!node) return;
            pinned.current =
              node.scrollHeight - node.scrollTop - node.clientHeight < 100;
            if (
              !pinned.current &&
              node.scrollTop < 100 &&
              data.olderStatus === "idle"
            )
              void data.loadOlder();
          }}
        >
          <div className="timeline-inner">
            {data.hasOlder && (
              <button
                className="quiet older-turns"
                disabled={data.olderStatus === "loading"}
                onClick={() => void data.loadOlder()}
              >
                {data.olderStatus === "loading"
                  ? "Loading earlier messages…"
                  : data.olderStatus === "error"
                    ? "Couldn’t load earlier messages. Retry"
                    : "Load earlier messages"}
              </button>
            )}
            {!runs.length && (
              <div className="empty-chat">
                <Brand iconOnly className="agent-mark large" />
                <h2>Workspace ready.</h2>
                <p className="muted">
                  Ask a question or describe a change to get started.
                </p>
              </div>
            )}
            <Timeline
              connection={data.connection}
              runs={runs}
              events={events}
              questions={questions}
              showUsage={showUsage}
              copy={copy}
              edit={
                blocked || instruction
                  ? undefined
                  : (text) => {
                      setInstruction(text);
                      input.current?.focus();
                    }
              }
            />
            {!reviewing &&
              reviewedTurn === last?.id &&
              last &&
              !!files?.length && (
                <button
                  className="change-summary"
                  onClick={() => setReviewing("changes")}
                >
                  <span className="row spread">
                    <strong>Changed files · {files.length}</strong>
                    <Icon name="chevron" />
                  </span>
                  {files.slice(0, 4).map((file) => (
                    <span className="row" key={file.path}>
                      <span className="file-path">{file.path}</span>
                      {file.binary ? (
                        "Binary"
                      ) : (
                        <>
                          <span className="addition">+{file.additions}</span>
                          <span className="deletion">−{file.deletions}</span>
                        </>
                      )}
                    </span>
                  ))}
                </button>
              )}
            {!reviewing && session.repository && (
              <div className="row pr-status small">
                {latestPublication?.status === "failed" && !blocked && (
                  <button
                    className="quiet"
                    onClick={() => setReviewing("changes")}
                  >
                    Publishing failed · View details
                  </button>
                )}
                {publishing ? (
                  <span role="status">Publishing to GitHub…</span>
                ) : (
                  hasDraft &&
                  !blocked &&
                  !publications.some(
                    (p) =>
                      p.status === "succeeded" &&
                      p.created_at >= last.created_at,
                  ) && (
                    <button
                      className="quiet"
                      onClick={() => setReviewing("pr")}
                    >
                      <Icon name="pull" />
                      {pushDraft ? "Review direct push" : "Review PR draft"}
                    </button>
                  )
                )}
              </div>
            )}
          </div>
        </div>
        <div className="compose-area">
          {copied && (
            <span className="copied" role="status">
              Copied
            </span>
          )}
          {question && (
            <QuestionForm
              question={question}
              answer={answer}
              setAnswer={setAnswer}
              busy={busy}
              onSubmit={() => {
                dismissReview();
                void perform(async () => {
                  await api(`/questions/${question.id}/answer`, "POST", {
                    answer: answer.trim(),
                  });
                  setAnswer("");
                  pinned.current = true;
                });
              }}
            />
          )}
          {error && (
            <p className="notice error" role="alert">
              {error}
            </p>
          )}
          <form
            className="composer"
            onSubmit={(e) => {
              e.preventDefault();
              void submit();
            }}
          >
            <ImagePreviews draft={draft} disabled={busy} />
            <textarea
              onPaste={draft.onPaste}
              ref={input}
              aria-label="Message Zuse"
              placeholder={
                question
                  ? "Answer the question above to continue"
                  : live
                    ? "Stop the run to send another message."
                    : "Ask a follow-up or describe the next change…"
              }
              rows={2}
              maxLength={32000}
              value={instruction}
              onChange={(e) => setInstruction(e.target.value)}
              disabled={
                busy || !!live || !!question || session.status !== "ready"
              }
              onKeyDown={(e) => {
                if (
                  e.key === "Enter" &&
                  !e.shiftKey &&
                  !e.nativeEvent.isComposing
                ) {
                  e.preventDefault();
                  void submit();
                }
              }}
            />
            <div className="composer-footer">
              <AttachButton
                draft={draft}
                disabled={
                  busy || !!live || !!question || session.status !== "ready"
                }
              />
              <span
                className="muted small model-label"
                title={"Configured model for new runs · " + model}
              >
                {model}
              </span>
              {live || question ? (
                <button
                  type="button"
                  className="quiet"
                  disabled={busy || stopping || !!live?.cancel_requested}
                  onClick={() => {
                    const run =
                      live ?? runs.find((r) => r.id === question?.run_id);
                    if (run)
                      void perform(async () => {
                        await api(`/runs/${run.id}/cancel`, "POST");
                        setStopping(true);
                      });
                  }}
                >
                  <Icon name="stop" />
                  {stopping || live?.cancel_requested ? "Stopping…" : "Stop"}
                </button>
              ) : (
                <button
                  className="send-button"
                  aria-label="Send message"
                  disabled={
                    busy ||
                    draft.reading ||
                    (!instruction.trim() && !draft.images.length) ||
                    session.status !== "ready"
                  }
                >
                  <Icon name="arrow" />
                </button>
              )}
            </div>
          </form>
        </div>
      </main>
    </ReviewSplit>
  );
}
