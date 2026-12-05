// Owns sign-in, sidebar navigation, session management and usage without exposing trusted server configuration.
import { useCallback, useEffect, useRef, useState } from "react";
import { api, ApiError, developmentToken } from "./api";
import { Icon } from "./icons";
import { NewSession } from "./NewSession";
import { SessionView } from "./SessionView";
import type { Session, Usage, User } from "./types";

function currentSession() {
  return location.pathname.match(/^\/chat\/([a-f0-9-]{36})$/i)?.[1] ?? "";
}
function Modal({
  title,
  close,
  children,
}: {
  title: string;
  close: () => void;
  children: React.ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    ref.current?.showModal();
  }, []);
  return (
    <dialog
      ref={ref}
      onCancel={close}
      onClick={(event) => {
        if (event.target === ref.current) close();
      }}
    >
      <div className="modal">
        <div className="row spread">
          <h2>{title}</h2>
          <button
            className="icon-button"
            aria-label="Close dialog"
            onClick={close}
          >
            <Icon name="close" />
          </button>
        </div>
        {children}
      </div>
    </dialog>
  );
}
function UsageDetails({ usage }: { usage: Usage }) {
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
export function App() {
  const [user, setUser] = useState<User | null>(),
    [mode, setMode] = useState("github"),
    [loginError, setLoginError] = useState("");
  const [credential, setCredential] = useState(""),
    [authBusy, setAuthBusy] = useState(false);
  const [sessions, setSessions] = useState<Session[]>([]),
    [selected, setSelected] = useState(currentSession);
  const [usage, setUsage] = useState<Usage>(),
    [showUsage, setShowUsage] = useState(false),
    [sidebar, setSidebar] = useState(false);
  const [error, setError] = useState(""),
    [initialError, setInitialError] = useState(""),
    [initialInstruction, setInitialInstruction] = useState(""),
    [version, setVersion] = useState(0);
  const [manage, setManage] = useState<{
      session: Session;
      action: "rename" | "delete";
    }>(),
    [title, setTitle] = useState(""),
    [manageBusy, setManageBusy] = useState(false),
    [manageError, setManageError] = useState("");
  useEffect(() => {
    setManageError("");
  }, [manage?.session.id, manage?.action]);
  const refresh = useCallback(() => setVersion((v) => v + 1), []);
  const authAttempt = useRef(0);
  const authController = useRef<AbortController | undefined>(undefined);
  const checkAuth = useCallback(
    async (showInvalid = false, background = false) => {
      const attempt = ++authAttempt.current;
      authController.current?.abort();
      const controller = new AbortController();
      authController.current = controller;
      if (!background) {
        setAuthBusy(true);
        setLoginError("");
      }
      try {
        const config = await api<{ mode: string }>(
          "/auth/config",
          "GET",
          undefined,
          controller.signal,
        );
        if (attempt !== authAttempt.current) return;
        setMode(config.mode);
        // Development bearer credentials must never override an existing GitHub session cookie.
        if (config.mode === "github") developmentToken("");
        const identity = await api<User>(
          "/auth/me",
          "GET",
          undefined,
          controller.signal,
        );
        if (attempt !== authAttempt.current) return;
        setUser((previous) =>
          previous?.id === identity.id ? previous : identity,
        );
        setLoginError("");
      } catch (e) {
        if (controller.signal.aborted || attempt !== authAttempt.current)
          return;
        if (e instanceof ApiError && e.status === 401) {
          setUser(null);
          setSessions([]);
          setUsage(undefined);
        } else
          setUser((previous) => (previous === undefined ? null : previous));
        if (showInvalid || !(e instanceof ApiError && e.status === 401))
          setLoginError((e as Error).message);
      } finally {
        if (attempt === authAttempt.current) setAuthBusy(false);
      }
    },
    [],
  );
  useEffect(() => {
    void checkAuth();
    const unauthorized = () => {
      ++authAttempt.current;
      authController.current?.abort();
      setAuthBusy(false);
      setUser(null);
      setSessions([]);
      setUsage(undefined);
      setLoginError(
        "Your sign-in expired. Sign in again to reopen your saved sessions.",
      );
    };
    window.addEventListener("zuse:unauthorized", unauthorized);
    const returned = () => {
      if (document.visibilityState === "visible") void checkAuth(false, true);
    };
    window.addEventListener("focus", returned);
    window.addEventListener("pageshow", returned);
    document.addEventListener("visibilitychange", returned);
    return () => {
      ++authAttempt.current;
      authController.current?.abort();
      window.removeEventListener("zuse:unauthorized", unauthorized);
      window.removeEventListener("focus", returned);
      window.removeEventListener("pageshow", returned);
      document.removeEventListener("visibilitychange", returned);
    };
  }, [checkAuth]);
  useEffect(() => {
    if (user !== null || mode !== "github") return;
    // Cookie changes have no browser event: notice a completed sign-in in another tab without a manual refresh.
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") void checkAuth(false, true);
    }, 3000);
    return () => clearInterval(timer);
  }, [user, mode, checkAuth]);
  useEffect(() => {
    const pop = () => {
      setSelected(currentSession());
      setInitialError("");
      setInitialInstruction("");
    };
    window.addEventListener("popstate", pop);
    return () => window.removeEventListener("popstate", pop);
  }, []);
  useEffect(() => {
    if (!user) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const [list, balance] = await Promise.all([
          api<Session[]>("/sessions", "GET", undefined, controller.signal),
          api<Usage>("/usage", "GET", undefined, controller.signal),
        ]);
        if (!controller.signal.aborted) {
          setSessions(list);
          setUsage(balance);
          setError("");
        }
      } catch (e) {
        if (!controller.signal.aborted) setError((e as Error).message);
      } finally {
        if (!controller.signal.aborted)
          timer = setTimeout(() => {
            void poll();
          }, 10000);
      }
    }
    void poll();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [user?.id, version]);
  function navigate(id: string) {
    history.pushState(null, "", id ? `/chat/${id}` : "/");
    setSelected(id);
    setSidebar(false);
    setInitialError("");
    setInitialInstruction("");
  }
  async function created(session: Session, instruction: string) {
    setSessions((old) => [session, ...old]);
    navigate(session.id);
    if (instruction) {
      try {
        await api(`/sessions/${session.id}/runs`, "POST", { instruction });
      } catch (e) {
        setInitialInstruction(instruction);
        setInitialError(
          `Workspace created, but the task did not start: ${(e as Error).message} Your instruction is kept below for retry.`,
        );
      }
    }
    refresh();
  }
  if (user === undefined)
    return (
      <div className="login-page">
        <span className="brand">
          zuse<span className="brand-code">code</span>
        </span>
        <p className="muted">Opening your workspace…</p>
      </div>
    );
  if (!user)
    return (
      <div className="login-page">
        <div className="login-content">
          <span className="brand">
            zuse<span className="brand-code">code</span>
          </span>
          <div className="eyebrow">YOUR CLOUD CODING WORKSPACE</div>
          <h1>
            From an idea
            <br />
            to a pull request.
          </h1>
          <p className="muted">
            An isolated workspace for your code.
            <br />
            An agent that keeps working with you.
          </p>
          {mode === "github" ? (
            <a className="primary button" href="/auth/github/login">
              <Icon name="github" />
              Continue with GitHub
            </a>
          ) : (
            <form
              onSubmit={(e) => {
                e.preventDefault();
                developmentToken(credential.trim());
                void checkAuth(true).then(() => setCredential(""));
              }}
            >
              <label>
                Development access token
                <input
                  type="password"
                  autoComplete="off"
                  value={credential}
                  onChange={(e) => setCredential(e.target.value)}
                  required
                  minLength={32}
                  placeholder="Paste your local ZUSE_API_TOKEN"
                />
              </label>
              <button className="primary full" disabled={authBusy}>
                {authBusy ? "Connecting…" : "Open local workspace"}
              </button>
              <p className="hint">
                Development mode · this tab only.
                <br />
                GitHub sign-in is available when the App is configured.
              </p>
            </form>
          )}
          {loginError && (
            <p className="notice error" role="alert">
              {loginError}
            </p>
          )}
          <button
            className="text-button muted small"
            onClick={() => {
              void checkAuth();
            }}
            disabled={authBusy}
          >
            Retry connection
          </button>
        </div>
        <span className="login-footer">ZUSE CODE · OPEN SOURCE</span>
      </div>
    );
  return (
    <div className="app-shell">
      <button
        className="mobile-menu icon-button"
        aria-label="Toggle sessions"
        onClick={() => setSidebar((v) => !v)}
      >
        <Icon name="menu" />
      </button>
      {sidebar && (
        <button
          className="sidebar-scrim"
          aria-label="Close sidebar"
          onClick={() => setSidebar(false)}
        />
      )}
      <aside className={`sidebar ${sidebar ? "open" : ""}`}>
        <a
          className="brand"
          href="/"
          onClick={(e) => {
            e.preventDefault();
            navigate("");
          }}
        >
          zuse<span className="brand-code">code</span>
        </a>
        <button className="new-session" onClick={() => navigate("")}>
          <Icon name="plus" />
          New session<span className="muted shortcut">↗</span>
        </button>
        <div className="sidebar-label">
          SESSIONS <span>{sessions.length}</span>
        </div>
        <nav className="session-nav" aria-label="Sessions">
          {sessions.length === 0 && (
            <p className="muted small sidebar-empty">
              Your sessions will appear here.
            </p>
          )}
          {sessions.map((session) => (
            <div
              className={`session-link ${selected === session.id ? "active" : ""}`}
              key={session.id}
            >
              <a
                href={`/chat/${session.id}`}
                onClick={(e) => {
                  e.preventDefault();
                  navigate(session.id);
                }}
              >
                <Icon name="chat" />
                <span>
                  <strong>{session.title}</strong>
                  <small>
                    {session.repository?.fullName ?? session.workspace_ref}
                  </small>
                </span>
                {["queued", "running", "waiting_for_user"].includes(
                  session.last_run_status ?? "",
                ) && (
                  <span className={`status-dot ${session.last_run_status}`} />
                )}
              </a>
              <div className="session-actions">
                <button
                  className="icon-button"
                  aria-label={`Rename ${session.title}`}
                  onClick={() => {
                    setManage({ session, action: "rename" });
                    setTitle(session.title);
                  }}
                >
                  <Icon name="edit" size={13} />
                </button>
                <button
                  className="icon-button"
                  aria-label={`Delete ${session.title}`}
                  onClick={() => setManage({ session, action: "delete" })}
                >
                  <Icon name="trash" size={13} />
                </button>
              </div>
            </div>
          ))}
        </nav>
        <div className="sidebar-bottom">
          <button className="usage-button" onClick={() => setShowUsage(true)}>
            <span className="row spread">
              <span>Weekly allowance</span>
              <span className="mono">
                {usage
                  ? `${Math.round(usage.tokens.weeklyRemaining / 1000)}k left`
                  : "…"}
              </span>
            </span>
            <progress
              value={usage?.tokens.weekly ?? 0}
              max={usage?.tokens.weeklyLimit ?? 1}
            />
          </button>
          <div className="account">
            <span className="avatar">
              {(user.github?.login ?? "D").slice(0, 1).toUpperCase()}
            </span>
            <span className="grow">
              <strong>{user.github?.login ?? "Developer"}</strong>
              <small>
                {user.development ? "Local workspace" : "GitHub connected"}
              </small>
            </span>
            <button
              className="text-button muted small"
              onClick={() => {
                void (async () => {
                  try {
                    if (!user.development) await api("/auth/logout", "POST");
                    ++authAttempt.current;
                    authController.current?.abort();
                    developmentToken("");
                    setUser(null);
                    setSessions([]);
                    setUsage(undefined);
                  } catch (e) {
                    setError((e as Error).message);
                  }
                })();
              }}
            >
              Sign out
            </button>
          </div>
        </div>
      </aside>
      <div className="workspace">
        {error && (
          <div className="global-notice notice error" role="alert">
            {error}
          </div>
        )}
        {selected ? (
          <SessionView
            key={selected}
            id={selected}
            initialError={initialError}
            initialInstruction={initialInstruction}
            updated={refresh}
          />
        ) : (
          <NewSession
            user={user}
            created={(session, instruction) => {
              void created(session, instruction);
            }}
          />
        )}
      </div>
      {showUsage && (
        <Modal title="Usage & limits" close={() => setShowUsage(false)}>
          {usage ? (
            <UsageDetails usage={usage} />
          ) : (
            <p className="muted">
              Usage is unavailable. Check the API connection.
            </p>
          )}
        </Modal>
      )}
      {manage && (
        <Modal
          title={
            manage.action === "rename" ? "Rename session" : "Delete session?"
          }
          close={() => {
            if (!manageBusy) setManage(undefined);
          }}
        >
          <form
            onSubmit={(e) => {
              e.preventDefault();
              setManageBusy(true);
              setManageError("");
              void (async () => {
                try {
                  await api(
                    `/sessions/${manage.session.id}`,
                    manage.action === "rename" ? "PATCH" : "DELETE",
                    manage.action === "rename"
                      ? { title: title.trim() }
                      : undefined,
                  );
                  if (
                    manage.action === "delete" &&
                    selected === manage.session.id
                  )
                    navigate("");
                  setManage(undefined);
                  refresh();
                } catch (e) {
                  setManageError((e as Error).message);
                } finally {
                  setManageBusy(false);
                }
              })();
            }}
          >
            {manageError && (
              <p className="notice error" role="alert">
                {manageError}
              </p>
            )}
            {manage.action === "rename" ? (
              <label>
                Session title
                <input
                  autoFocus
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  required
                  maxLength={200}
                />
              </label>
            ) : (
              <p>
                Delete “{manage.session.title}” and its saved workspace? This
                cannot be undone.
              </p>
            )}
            <div className="row end">
              <button
                type="button"
                className="quiet"
                disabled={manageBusy}
                onClick={() => setManage(undefined)}
              >
                Cancel
              </button>
              <button
                className={manage.action === "delete" ? "danger" : "primary"}
                disabled={
                  manageBusy || (manage.action === "rename" && !title.trim())
                }
              >
                {manageBusy
                  ? "Saving…"
                  : manage.action === "rename"
                    ? "Save name"
                    : "Delete session"}
              </button>
            </div>
          </form>
        </Modal>
      )}
    </div>
  );
}
