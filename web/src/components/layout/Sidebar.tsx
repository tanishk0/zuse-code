import { Brand } from "../Brand";
import { Icon } from "../Icon";
import { relativeTime } from "../../lib/format";
import type { Session, Usage, User } from "../../types";
import { useDrawer } from "../../hooks/useDrawer";
import { Menu } from "../Menu";
import { usePreferences } from "../../features/settings/preferences";
import { useEffect, useState } from "react";

interface SidebarProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onPresenceChange: (present: boolean) => void;
  user: User;
  sessions: Session[];
  selected: string;
  usage?: Usage;
  collapse: () => void;
  navigate: (id: string, project?: Session) => void;
  showUsage: () => void;
  manage: (session: Session, action: "rename" | "delete") => void;
  signOut: () => void;
}
export function Sidebar({
  collapse,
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
  const [query, setQuery] = useState("");
  const [folded, setFolded] = useState<string[]>([]);
  const { settings, save } = usePreferences();
  const groups = new Map<string, Session[]>();
  const filter = query.trim().toLowerCase();
  for (const session of sessions) {
    const name = session.repository?.fullName ?? session.workspace_ref;
    if (settings.hidden.includes(name) && !filter && session.id !== selected)
      continue;
    if (!(name + " " + session.title).toLowerCase().includes(filter)) continue;
    const group = groups.get(name) ?? [];
    group.push(session);
    groups.set(name, group);
  }
  const projects = [...groups].sort(
    ([a], [b]) =>
      Number(settings.pinned.includes(b)) - Number(settings.pinned.includes(a)),
  );
  const login = user.github?.login ?? "Developer";
  function newTask(project?: Session) {
    setQuery("");
    navigate("", project);
    requestAnimationFrame(() =>
      document
        .querySelector<HTMLElement>(
          project
            ? ".home textarea"
            : ".source-control input, .source-control select",
        )
        ?.focus(),
    );
  }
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

        <div className="row spread rail-heading">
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
          <button
            className="icon-button collapse-sidebar"
            aria-label="Collapse sidebar"
            onClick={collapse}
          >
            <Icon name="sidebar" size={19} />
          </button>
        </div>
        <button
          className="new-session"
          aria-label="New task"
          onClick={() => newTask()}
        >
          <Icon name="plus" size={18} />
          {user.development ? "New task" : "Add new repo"}
          <kbd>{navigator.platform.startsWith("Mac") ? "⌘K" : "Ctrl K"}</kbd>
        </button>
        <label className="rail-search">
          <Icon name="search" />
          <input
            type="search"
            aria-label="Filter tasks"
            placeholder="Search…"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setFolded([]);
            }}
          />
        </label>
        <a className="rail-settings" href="#settings">
          <Icon name="settings" />
          Settings
        </a>
        <div className="sidebar-label">
          Projects <span>{projects.length}</span>
        </div>
        <nav className="session-nav" aria-label="Sessions">
          {!projects.length && (
            <p className="muted sidebar-empty">
              {filter ? "No matching tasks." : "Start a task to see it here."}
            </p>
          )}
          {projects.map(([name, items]) => {
            const project = items[0]!;
            const pinned = settings.pinned.includes(name);
            const hidden = settings.hidden.includes(name);
            const label = name.split("/").at(-1);
            const expanded = !folded.includes(name);
            return (
              <div className="project" key={name}>
                <div className="project-heading">
                  <button
                    type="button"
                    className="project-name"
                    title={name}
                    onClick={() =>
                      setFolded(
                        expanded
                          ? [...folded, name]
                          : folded.filter((n) => n !== name),
                      )
                    }
                    aria-expanded={expanded}
                  >
                    <Icon name={pinned ? "pin" : "folder"} />
                    <span>{label}</span>
                  </button>
                  <Menu
                    label={"Project options for " + name}
                    align="right"
                    actions={[
                      {
                        icon: "chat",
                        label: "New chat",
                        run: () => newTask(project),
                      },
                      {
                        icon: "settings",
                        label: "Repository settings",
                        run: () => (location.hash = "account"),
                      },
                      {
                        icon: "pin",
                        label: pinned ? "Unpin project" : "Pin project",
                        run: () =>
                          save({
                            pinned: pinned
                              ? settings.pinned.filter((n) => n !== name)
                              : [name, ...settings.pinned],
                          }),
                      },
                      {
                        icon: "remove",
                        label: hidden ? "Show in sidebar" : "Hide from sidebar",
                        run: () => {
                          save({
                            hidden: hidden
                              ? settings.hidden.filter((n) => n !== name)
                              : [...settings.hidden, name],
                          });
                          if (!hidden && items.some((s) => s.id === selected))
                            navigate("");
                        },
                      },
                    ]}
                  >
                    <Icon name="more" size={18} />
                  </Menu>
                  <button
                    className="icon-button"
                    aria-label={"New chat in " + name}
                    onClick={() => newTask(project)}
                  >
                    <Icon name="chat" />
                  </button>
                </div>
                <div className="project-chats" hidden={!expanded}>
                  {items.map((session) => (
                    <div
                      className={
                        "session-link" +
                        (selected === session.id ? " active" : "")
                      }
                      key={session.id}
                    >
                      <a
                        href={"/chat/" + session.id}
                        aria-current={
                          selected === session.id ? "page" : undefined
                        }
                        onClick={(e) => {
                          e.preventDefault();
                          navigate(session.id);
                        }}
                      >
                        <strong title={session.title}>{session.title}</strong>
                        <small
                          title={new Date(session.updated_at).toLocaleString()}
                        >
                          {relativeTime(session.updated_at)}
                          {session.last_run_status && (
                            <>
                              {" "}
                              ·{" "}
                              <span className={session.last_run_status}>
                                {session.last_run_status === "waiting_for_user"
                                  ? "Needs input"
                                  : session.last_run_status.replaceAll(
                                      "_",
                                      " ",
                                    )}
                              </span>
                            </>
                          )}
                        </small>
                      </a>
                      <div className="session-actions">
                        <button
                          className="icon-button"
                          aria-label={"Rename " + session.title}
                          onClick={() => manage(session, "rename")}
                        >
                          <Icon name="edit" size={14} />
                        </button>
                        <button
                          className="icon-button"
                          aria-label={"Delete " + session.title}
                          onClick={() => manage(session, "delete")}
                        >
                          <Icon name="trash" size={14} />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            );
          })}
        </nav>
        <div className="sidebar-bottom">
          <button
            className="usage-button"
            aria-label="Weekly allowance"
            onClick={showUsage}
          >
            <span className="row spread">
              Weekly allowance
              <Icon name="chevron" size={14} />
            </span>
            <progress
              aria-label="Weekly usage"
              value={usage?.percentUsed.weekly}
              max={100}
            />
            {usage && (
              <small>
                Resets{" "}
                {new Date(usage.resets.weekly).toLocaleString(undefined, {
                  weekday: "short",
                  hour: "2-digit",
                  minute: "2-digit",
                  timeZoneName: "short",
                })}
              </small>
            )}
          </button>
          <div className="account">
            <Menu
              className="identity"
              label="Account menu"
              actions={[
                {
                  label: "Account & GitHub",
                  icon: "user",
                  run: () => (location.hash = "account"),
                },
                { label: "Usage & limits", icon: "usage", run: showUsage },
                {
                  label: "Settings",
                  icon: "settings",
                  run: () => (location.hash = "settings"),
                },
                {
                  label: "Sign out",
                  icon: "logout",
                  run: signOut,
                  danger: true,
                },
              ]}
            >
              <span className="avatar">{login[0]?.toUpperCase()}</span>
              <span className="grow">
                <strong>{login}</strong>
                <small>
                  {user.development ? "Local workspace" : "GitHub connected"}
                </small>
              </span>
            </Menu>
            <button
              className="icon-button"
              aria-label="Sign out"
              title="Sign out"
              onClick={signOut}
            >
              <Icon name="logout" size={18} />
            </button>
          </div>
        </div>
      </aside>
    </>
  );
}
