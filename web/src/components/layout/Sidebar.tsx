import { Brand } from "../Brand";
import { Icon } from "../Icon";
import { relativeTime } from "../../lib/format";
import type { Session, Usage, User } from "../../types";
import { useDrawer } from "../../hooks/useDrawer";
import { useEffect } from "react";

interface SidebarProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onPresenceChange: (present: boolean) => void;
  user: User;
  sessions: Session[];
  selected: string;
  usage?: Usage;
  navigate: (id: string) => void;
  showUsage: () => void;
  manage: (session: Session, action: "rename" | "delete") => void;
  signOut: () => void;
}
export function Sidebar({
  open,
  onOpenChange,
  onPresenceChange,
  user,
  sessions,
  selected,
  usage,
  navigate,
  showUsage,
  manage,
  signOut,
}: SidebarProps) {
  const drawer = useDrawer(open, onOpenChange);
  useEffect(() => {
    onPresenceChange(drawer.mobile && drawer.present);
  }, [drawer.mobile, drawer.present, onPresenceChange]);
  return (
    <>
      {drawer.mobile && drawer.present && (
        <button
          ref={drawer.scrim}
          style={{ opacity: drawer.progress }}
          className="sidebar-scrim"
          aria-label="Close sidebar"
          tabIndex={-1}
          onClick={() => onOpenChange(false)}
        />
      )}
      <aside
        ref={drawer.panel}
        id="session-sidebar"
        className="sidebar"
        data-present={drawer.present}
        inert={drawer.mobile && !drawer.present}
        role={drawer.mobile ? "dialog" : undefined}
        aria-modal={drawer.mobile && drawer.present ? true : undefined}
        aria-label={drawer.mobile ? "Sessions" : undefined}
      >
        <button
          className="drawer-close icon-button"
          data-drawer-close
          aria-label="Close sessions"
          onClick={() => onOpenChange(false)}
        >
          <Icon name="close" size={20} />
        </button>
        <div
          className="drawer-drag-zone"
          aria-hidden="true"
          {...drawer.dragHandlers}
        >
          <span />
        </div>
        <a
          className="brand-link"
          href="/"
          aria-label="Zuse Code home"
          onClick={(e) => {
            e.preventDefault();
            navigate("");
          }}
        >
          <Brand />
        </a>
        <button className="new-session" onClick={() => navigate("")}>
          <Icon name="plus" />
          New task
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
                aria-current={selected === session.id ? "page" : undefined}
                onClick={(e) => {
                  e.preventDefault();
                  navigate(session.id);
                }}
              >
                <Icon name="chat" />
                <span>
                  <strong>{session.title}</strong>
                  <small title={new Date(session.updated_at).toLocaleString()}>
                    {relativeTime(session.updated_at)}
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
                    manage(session, "rename");
                  }}
                >
                  <Icon name="edit" size={13} />
                </button>
                <button
                  className="icon-button"
                  aria-label={`Delete ${session.title}`}
                  onClick={() => manage(session, "delete")}
                >
                  <Icon name="trash" size={13} />
                </button>
              </div>
            </div>
          ))}
        </nav>
        <div className="sidebar-bottom">
          <button
            className="usage-button"
            aria-label="Weekly allowance"
            onClick={showUsage}
          >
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
            <button className="text-button muted small" onClick={signOut}>
              Sign out
            </button>
          </div>
        </div>
      </aside>
    </>
  );
}
