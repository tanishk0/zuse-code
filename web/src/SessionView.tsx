// Coordinates chat, clarification, cancellation and immutable review while preserving the ongoing product session.
import { useEffect, useRef, useState } from "react";
import { api } from "./api";
import { Icon } from "./icons";
import { ReviewPanel } from "./ReviewPanel";
import { Timeline } from "./Timeline";
import { useSession } from "./useSession";

export function SessionView({
  id,
  initialError,
  initialInstruction,
  updated,
}: {
  id: string;
  initialError?: string;
  initialInstruction?: string;
  updated: () => void;
}) {
  const data = useSession(id),
    { session, runs, events, questions, publications, live, refresh } = data;
  const [instruction, setInstruction] = useState(""),
    [answer, setAnswer] = useState("");
  const [reviewing, setReviewing] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(initialError ?? ""),
    [stopping, setStopping] = useState(false);
  const timeline = useRef<HTMLDivElement>(null),
    pinned = useRef(true);
  const question = questions.find((q) => q.status === "pending"),
    last = runs.at(-1);
  useEffect(() => {
    if (initialError) setError(initialError);
  }, [initialError]);
  useEffect(() => {
    if (initialInstruction) setInstruction(initialInstruction);
  }, [initialInstruction]);
  useEffect(() => {
    if (pinned.current && timeline.current)
      timeline.current.scrollTop = timeline.current.scrollHeight;
  }, [events, runs.length, question?.id]);
  useEffect(() => {
    setStopping(false);
  }, [live?.id, question?.id]);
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
    if (!instruction.trim() || live || question) return;
    const value = instruction.trim();
    await perform(async () => {
      await api(`/sessions/${id}/runs`, "POST", { instruction: value });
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
  return (
    <div className={`session-layout ${reviewing ? "reviewing" : ""}`}>
      <main className="chat-pane">
        <header className="session-header">
          <div className="session-title">
            <h2>{session.title}</h2>
            <span className="muted small">
              <Icon name="branch" />
              {session.repository?.fullName ?? session.workspace_ref}{" "}
              <span className="separator">/</span>{" "}
              {session.repository?.baseBranch ?? "workspace"}
            </span>
          </div>
          <button
            className={`quiet ${reviewing ? "selected" : ""}`}
            onClick={() => setReviewing((v) => !v)}
          >
            <Icon name="panel" />
            Review
          </button>
        </header>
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
            if (node)
              pinned.current =
                node.scrollHeight - node.scrollTop - node.clientHeight < 100;
          }}
        >
          <div className="timeline-inner">
            {!runs.length && (
              <div className="empty-chat">
                <span className="agent-mark large">z</span>
                <h2>Workspace ready.</h2>
                <p className="muted">
                  Ask a question or describe a change to get started.
                </p>
              </div>
            )}
            <Timeline runs={runs} events={events} questions={questions} />
            {live && (
              <div className="working">
                <span className="status-dot running" />
                {live.status === "queued"
                  ? "Waiting for a worker"
                  : "Working in your sandbox"}
                <span className="muted small">{data.connection}</span>
              </div>
            )}
          </div>
        </div>
        <div className="compose-area">
          {question && (
            <form
              className="question"
              onSubmit={(e) => {
                e.preventDefault();
                void perform(async () => {
                  await api(`/questions/${question.id}/answer`, "POST", {
                    answer: answer.trim(),
                  });
                  setAnswer("");
                  pinned.current = true;
                });
              }}
            >
              <div className="eyebrow">INPUT NEEDED</div>
              <p>{question.question}</p>
              <div className="question-options">
                {question.options.map((option) => (
                  <button
                    className={`quiet ${answer === option ? "selected" : ""}`}
                    key={option}
                    type="button"
                    onClick={() => setAnswer(option)}
                  >
                    {option}
                  </button>
                ))}
              </div>
              <div className="row">
                <input
                  aria-label="Answer the agent"
                  value={answer}
                  onChange={(e) => setAnswer(e.target.value)}
                  maxLength={8000}
                  placeholder="Choose an option or write an answer…"
                  required
                />
                <button className="primary" disabled={busy || !answer.trim()}>
                  Continue
                  <Icon name="arrow" />
                </button>
              </div>
            </form>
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
            <textarea
              aria-label="Message Zuse"
              placeholder={
                question
                  ? "Answer the question above to continue"
                  : live
                    ? "Zuse is working. Stop the run to send another message."
                    : "Ask a follow-up or describe the next change…"
              }
              rows={3}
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
              <span className="muted small model-label">
                {session.model_config.model}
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
                    busy || !instruction.trim() || session.status !== "ready"
                  }
                >
                  <Icon name="arrow" />
                </button>
              )}
            </div>
          </form>
          <div className="compose-hint">
            <span>
              {live
                ? "Closing this tab won't stop the run."
                : last
                  ? "Continue from your saved workspace."
                  : "Changes stay in this session until you approve publishing."}
            </span>
            <span>↵ Send · Shift ↵ New line</span>
          </div>
        </div>
      </main>
      {reviewing && (
        <ReviewPanel
          session={session}
          disabled={!!live}
          publications={publications}
          refreshed={() => {
            refresh();
            updated();
          }}
          close={() => setReviewing(false)}
        />
      )}
    </div>
  );
}
