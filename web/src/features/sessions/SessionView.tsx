import {
  AttachButton,
  ImagePreviews,
  useChatImages,
} from "./components/ChatImages";
// Coordinates chat, clarification, cancellation and immutable review while preserving the ongoing product session.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { api, submitInstruction } from "../../lib/api";
import { Brand } from "../../components/Brand";
import { Icon } from "../../components/Icon";
import { Modal } from "../../components/Modal";
import { ReviewPanel } from "../reviews/ReviewPanel";
import { QuestionForm } from "./components/QuestionForm";
import { Timeline } from "./Timeline";
import { useSession } from "./hooks/useSession";
import { busyPublication } from "../../types";

type Version = { id: string; reason: string; created_at: string };

export function SessionView({
  id,
  initialError,
  initialInstruction,
  updated,
}: {
  id: string;
  initialError?: string;
  initialInstruction?: { text: string; images: string[] };
  updated: () => void;
}) {
  const draft = useChatImages();
  const data = useSession(id),
    { session, runs, events, questions, publications, live, refresh } = data;
  const [instruction, setInstruction] = useState(""),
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
  const activity = live && events[live.id]?.at(-1);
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
    if (previous?.turn.isConnected && !pinned.current)
      node.scrollTop += previous.turn.offsetTop - previous.top;
    anchor.current = { turn, top: turn.offsetTop };
  }, [runs[0]?.id, data.hasOlder]);
  useLayoutEffect(() => {
    if (!reviewing && pinned.current && timeline.current)
      timeline.current.scrollTop = timeline.current.scrollHeight;
  }, [events, runs.length, question?.id, reviewing]);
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
    if (
      busy ||
      draft.reading ||
      (!instruction.trim() && !draft.images.length) ||
      live ||
      question
    )
      return;
    const value = instruction.trim();
    await perform(async () => {
      await submitInstruction(id, value, draft.images);
      setReviewing(undefined);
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
  const prLabel = published ? "Update PR" : "Create PR";
  const hasDraft =
    last?.status === "completed" &&
    !session.recovery &&
    events[last.id]?.some(
      (e) =>
        e.type === "tool.completed" &&
        e.payload.name === "preparePullRequest" &&
        !e.payload.isError,
    );
  const blocked = !!live || !!question || busy || !session.checkpoint_id;
  return (
    <div className="session-layout">
      <main className="chat-pane">
        <header className="session-header">
          <div className="session-title">
            <h2>{session.title}</h2>
            <span className="muted small">
              <Icon name="branch" />
              {session.repository?.fullName ?? session.workspace_ref}{" "}
              {session.repository?.taskBranch && (
                <span
                  className="branch-name"
                  title={session.repository.taskBranch}
                >
                  {session.repository.taskBranch.slice(0, 13)} →{" "}
                  {session.repository.baseBranch}
                </span>
              )}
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
            </span>
          </div>
          <button
            className="quiet"
            style={{ marginLeft: "auto" }}
            disabled={busy || !!live || !!question || !session.checkpoint_id}
            onClick={() =>
              void perform(async () => {
                const versions = await api<Version[]>(
                  `/sessions/${id}/checkpoints`,
                );
                setHistory({ expected: session.checkpoint_id, versions });
              })
            }
          >
            <Icon name="history" />
            History
          </button>
          <button
            className={`quiet ${reviewing === "changes" ? "selected" : ""}`}
            aria-expanded={reviewing === "changes"}
            disabled={blocked && !reviewing}
            onClick={() =>
              setReviewing(reviewing === "changes" ? undefined : "changes")
            }
          >
            <Icon name="panel" />
            Review
          </button>
          {session.repository && (
            <button
              className="quiet pr-action"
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
            <Timeline runs={runs} events={events} questions={questions} />
            {reviewing ? (
              <ReviewPanel
                session={session}
                disabled={blocked}
                publications={publications}
                preparing={reviewing === "pr"}
                setPreparing={(value) => setReviewing(value ? "pr" : "changes")}
                refreshed={refresh}
                close={() => setReviewing(undefined)}
              />
            ) : (
              session.repository && (
                <div className="row pr-status small">
                  {published && (
                    <a href={published.pr_url} target="_blank" rel="noreferrer">
                      Open PR ↗
                    </a>
                  )}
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
                        Review PR draft
                      </button>
                    )
                  )}
                </div>
              )
            )}
            {live && (
              <div className="working">
                <span className="status-dot running" />
                {live.status === "queued"
                  ? "Waiting for a worker"
                  : activity?.type === "model.retry"
                    ? activity.payload.text
                    : "Working in your sandbox"}
                <span className="muted small">{data.connection}</span>
              </div>
            )}
          </div>
        </div>
        <div className="compose-area">
          {question && (
            <QuestionForm
              question={question}
              answer={answer}
              setAnswer={setAnswer}
              busy={busy}
              onSubmit={() => {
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
              <AttachButton
                draft={draft}
                disabled={
                  busy || !!live || !!question || session.status !== "ready"
                }
              />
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
    </div>
  );
}
