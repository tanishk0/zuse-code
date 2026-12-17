import { useCallback, useEffect, useState } from "react";
import { api, submitInstruction } from "../lib/api";
import { Icon } from "../components/Icon";
import { Modal } from "../components/Modal";
import { Sidebar } from "../components/layout/Sidebar";
import { LoginPage } from "../features/auth/LoginPage";
import { useAuth } from "../features/auth/hooks/useAuth";
import { NewSession } from "../features/sessions/NewSession";
import { SessionView } from "../features/sessions/SessionView";
import {
  SessionManagementDialog,
  type SessionManagement,
} from "../features/sessions/components/SessionManagementDialog";
import { UsageDetails } from "../features/usage/UsageDetails";
import type { Session, Usage, User } from "../types";
import { useInputModality } from "../hooks/useInputModality";

import {
  PreferencesProvider,
  useCompletionAlerts,
} from "../features/settings/preferences";
import { SettingsPage } from "../features/settings/SettingsPage";

function currentSession() {
  return location.pathname.match(/^\/chat\/([a-f0-9-]{36})$/i)?.[1] ?? "";
}
export function App() {
  useInputModality();
  const auth = useAuth();
  if (!auth.user) return <LoginPage auth={auth} />;
  return (
    <PreferencesProvider key={auth.user.id} user={auth.user.id}>
      <Workspace user={auth.user} logout={auth.signOut} />
    </PreferencesProvider>
  );
}
function Workspace({
  user,
  logout,
}: {
  user: User;
  logout: () => Promise<void>;
}) {
  const [source, setSource] = useState<Session>();
  const [collapsed, setCollapsed] = useState(false);
  const [page, setPage] = useState(location.hash);
  const settingsOpen = page === "#settings" || page === "#account";
  useEffect(() => {
    const hash = () => {
      setPage(location.hash);
      setSidebar(false);
    };
    window.addEventListener("hashchange", hash);
    return () => window.removeEventListener("hashchange", hash);
  }, []);
  function signOut() {
    void logout().catch((e: Error) => setError(e.message));
  }

  const [sessions, setSessions] = useState<Session[]>([]),
    [selected, setSelected] = useState(currentSession);
  const [usage, setUsage] = useState<Usage>(),
    [showUsage, setShowUsage] = useState(false),
    [sidebar, setSidebar] = useState(false),
    [sidebarPresent, setSidebarPresent] = useState(false);
  const [error, setError] = useState(""),
    [initialError, setInitialError] = useState(""),
    [initialInstruction, setInitialInstruction] = useState<{
      text: string;
      images: string[];
    }>(),
    [version, setVersion] = useState(0);
  const [manage, setManage] = useState<SessionManagement>();
  useCompletionAlerts(sessions);
  const refresh = useCallback(() => setVersion((v) => v + 1), []);
  useEffect(() => {
    const pop = () => {
      if (currentSession() === selected) return;
      setSource(undefined);
      setSelected(currentSession());
      setInitialError("");
      setInitialInstruction(undefined);
    };
    window.addEventListener("popstate", pop);
    return () => window.removeEventListener("popstate", pop);
  }, [selected]);
  useEffect(() => {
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
          setUsage(balance.percentUsed ? balance : undefined);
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
  function navigate(id: string, project?: Session) {
    setPage("");
    setSource(project);
    history.pushState(null, "", id ? `/chat/${id}` : "/");
    setSelected(id);
    setSidebar(false);
    setInitialError("");
    setInitialInstruction(undefined);
  }
  async function created(
    session: Session,
    instruction: string,
    images: string[],
  ) {
    setSessions((old) => [session, ...old]);
    navigate(session.id);
    if (instruction || images.length) {
      try {
        await submitInstruction(session.id, instruction, images);
      } catch (e) {
        if (currentSession() !== session.id) return;
        setInitialInstruction({ text: instruction, images });
        setInitialError(
          /usage limit reached/i.test((e as Error).message)
            ? (e as Error).message
            : `Workspace created. Could not confirm the task started. ${(e as Error).message} Your instruction is kept below for retry.`,
        );
      }
    }
    refresh();
  }
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (
        (e.ctrlKey || e.metaKey) &&
        e.key.toLowerCase() === "k" &&
        !settingsOpen &&
        !document.querySelector("dialog[open]")
      ) {
        e.preventDefault();
        navigate("");
        requestAnimationFrame(() =>
          document
            .querySelector<HTMLElement>(
              ".source-control input, .source-control select",
            )
            ?.focus(),
        );
      }
    };
    window.addEventListener("keydown", key);
    return () => window.removeEventListener("keydown", key);
  }, [settingsOpen]);
  return (
    <>
      {settingsOpen && (
        <SettingsPage
          user={user}
          account={page === "#account"}
          signOut={signOut}
          error={error}
        />
      )}
      <div
        className="app-shell"
        hidden={settingsOpen}
        data-collapsed={collapsed}
      >
        {collapsed && (
          <button
            className="expand-sidebar icon-button"
            aria-label="Expand sidebar"
            onClick={() => setCollapsed(false)}
          >
            <Icon name="sidebar" size={19} />
          </button>
        )}
        <button
          className="mobile-menu icon-button"
          aria-label="Toggle sessions"
          aria-expanded={sidebar}
          aria-controls="session-sidebar"
          onClick={() => setSidebar((v) => !v)}
        >
          <Icon name="menu" />
        </button>
        <Sidebar
          open={sidebar}
          onOpenChange={setSidebar}
          onPresenceChange={setSidebarPresent}
          user={user}
          sessions={sessions}
          selected={selected}
          usage={usage}
          navigate={navigate}
          showUsage={() => setShowUsage(true)}
          manage={(session, action) => setManage({ session, action })}
          signOut={signOut}
          collapse={() => setCollapsed(true)}
        />
        <div className="workspace" inert={sidebarPresent}>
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
              manage={(session, action) => setManage({ session, action })}
              showUsage={() => setShowUsage(true)}
            />
          ) : (
            <NewSession
              key={source?.id ?? "new"}
              source={source}
              user={user}
              created={created}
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
          <SessionManagementDialog
            key={manage.session.id + manage.action}
            manage={manage}
            close={() => setManage(undefined)}
            saved={refresh}
            deleted={(id) => {
              if (selected === id) navigate("");
            }}
          />
        )}
      </div>
    </>
  );
}
