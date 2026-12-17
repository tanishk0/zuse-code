import { useEffect, useState } from "react";
import { Brand } from "../../components/Brand";
import { Icon } from "../../components/Icon";
import { Modal } from "../../components/Modal";
import { allPages, api } from "../../lib/api";
import type { Installation, Repo, User } from "../../types";
import { defaults, usePreferences, type Options } from "./preferences";

export function SettingsPage({
  user,
  account,
  signOut,
  error,
}: {
  user: User;
  account: boolean;
  signOut: () => void;
  error: string;
}) {
  useEffect(() => {
    document.querySelector<HTMLElement>(".settings-page h1")?.focus();
  }, [account]);
  return (
    <div className="settings-page">
      <header>
        <div className="row spread">
          <div className="row">
            <Brand iconOnly />
            <strong>Zuse Code</strong>
            <span className="muted">/</span>
            <span className="muted">
              {account ? "Account & GitHub" : "Settings"}
            </span>
          </div>
          <nav aria-label="Settings navigation">
            <a href="#settings" aria-current={!account ? "page" : undefined}>
              Settings
            </a>
            <a href="#account" aria-current={account ? "page" : undefined}>
              Account & GitHub
            </a>
            <a href="#" className="quiet">
              <Icon name="back" /> Workspace
            </a>
          </nav>
        </div>
      </header>
      <main>
        {error && (
          <p role="alert" className="notice error">
            {error}
          </p>
        )}
        {account ? <Account user={user} signOut={signOut} /> : <Settings />}
      </main>
    </div>
  );
}

const controls = [
  [
    "saveDrafts",
    "Save text drafts in this browser",
    "Restore unsent messages on reload. Images stay in memory.",
  ],
  [
    "draftPR",
    "Open PRs as draft by default",
    "Create pull requests in draft state until ready for review.",
  ],
  [
    "alerts",
    "Desktop completion alerts",
    "Get notified when a task finishes or needs input while Zuse is open.",
  ],
] as const;

function Settings() {
  const { settings, save, clear } = usePreferences();
  const [form, setForm] = useState<Options>({
    saveDrafts: settings.saveDrafts,
    draftPR: settings.draftPR,
    alerts: settings.alerts,
  });
  const [confirm, setConfirm] = useState(false);
  const [message, setMessage] = useState("");
  const [model, setModel] = useState("Loading…");
  useEffect(() => {
    const controller = new AbortController();
    api<{ name: string }[]>("/models", "GET", undefined, controller.signal)
      .then((list) => setModel(list[0]?.name ?? "Unavailable"))
      .catch(() => setModel("Unavailable"));
    return () => controller.abort();
  }, []);
  async function submit() {
    if (
      form.alerts &&
      (!("Notification" in window) ||
        (await Notification.requestPermission()) !== "granted")
    ) {
      setMessage(
        "Allow notifications in this browser or turn off alerts to save.",
      );
      return;
    }
    if (save(form)) setMessage("Settings saved.");
  }
  return (
    <>
      <div>
        <h1 tabIndex={-1}>Workspace Settings</h1>
        <p>Manage your agent defaults, browser storage and pull requests.</p>
      </div>
      <section>
        <div>
          <h2>Agent Defaults</h2>
          <p>Configured by the server for new tasks across all repositories.</p>
        </div>
        <div className="setting">
          <div>
            Default model<p>Model used when starting a session.</p>
          </div>
          <span className="setting-value">{model}</span>
        </div>
        <div className="setting">
          <div>
            Execution mode
            <p>The agent can run commands and edit files inside the sandbox.</p>
          </div>
          <span className="setting-value">
            <Icon name="auto" />
            Auto-run
          </span>
        </div>
      </section>
      <section>
        <div>
          <h2>Sandbox & Privacy</h2>
          <p>Preferences apply to this account in this browser.</p>
        </div>
        {controls.map(([key, title, description]) => (
          <label className="setting" key={key}>
            <span>
              {title}
              <small>{description}</small>
            </span>
            <input
              type="checkbox"
              role="switch"
              aria-label={title}
              checked={form[key]}
              onChange={(e) => {
                setForm({ ...form, [key]: e.target.checked });
                setMessage("");
              }}
            />
          </label>
        ))}
        <div className="row end">
          <span role="status" className="muted grow">
            {message}
          </span>
          <button
            className="quiet"
            onClick={() => {
              setForm(defaults);
              setMessage("");
            }}
          >
            Reset
          </button>
          <button className="primary" onClick={() => void submit()}>
            Save changes
          </button>
        </div>
      </section>
      <section>
        <div className="setting">
          <div>
            Clear local workspace
            <p>
              Remove saved text drafts, pins and hidden projects from this
              browser.
            </p>
          </div>
          <button
            className="quiet destructive"
            onClick={() => setConfirm(true)}
          >
            Clear cache
          </button>
        </div>
      </section>
      {confirm && (
        <Modal title="Clear local workspace?" close={() => setConfirm(false)}>
          <p>
            Saved drafts and project preferences will be removed. Your server
            sessions will stay available.
          </p>
          <div className="row end">
            <button className="quiet" onClick={() => setConfirm(false)}>
              Cancel
            </button>
            <button
              className="danger"
              onClick={() => {
                clear();
                save({ pinned: [], hidden: [] });
                setConfirm(false);
                setMessage("Local cache cleared.");
              }}
            >
              Clear cache
            </button>
          </div>
        </Modal>
      )}
    </>
  );
}

function Account({ user, signOut }: { user: User; signOut: () => void }) {
  const { settings, save } = usePreferences();
  const [repos, setRepos] = useState<Repo[]>([]);
  const [version, setVersion] = useState(0);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const login = user.github?.login ?? "Developer";
  useEffect(() => {
    if (user.development) return;
    const controller = new AbortController();
    const { signal } = controller;
    setLoading(true);
    setError("");
    setRepos([]);
    void (async () => {
      const installations = await allPages<Installation>(
        "/github/installations",
        "installations",
        signal,
      );
      const list = await Promise.all(
        installations.map((i) =>
          allPages<Repo>(
            "/github/installations/" + i.id + "/repositories",
            "repositories",
            signal,
          ),
        ),
      );
      if (!signal.aborted)
        setRepos([
          ...new Map(list.flat().map((repo) => [repo.id, repo])).values(),
        ]);
    })()
      .catch((e: Error) => {
        if (!signal.aborted) setError(e.message);
      })
      .finally(() => {
        if (!signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [user.development, version]);
  return (
    <>
      <div>
        <h1 tabIndex={-1}>Account & GitHub</h1>
        <p>Manage your Zuse Code identity and repository access.</p>
      </div>
      <section>
        <div className="setting">
          <div className="row">
            <span className="avatar">{login[0]?.toUpperCase()}</span>
            <div>
              {login}
              <p>
                {user.development ? "Local workspace" : "Signed in via GitHub"}
              </p>
            </div>
          </div>
          <button className="quiet" onClick={signOut}>
            <Icon name="logout" />
            Sign out
          </button>
        </div>
      </section>
      {!user.development && (
        <>
          <section>
            <div>
              <h2 className="row">
                <Icon name="github" size={19} /> GitHub Integration{" "}
                <span className="connected">Connected</span>
              </h2>
              <p>
                Manage repository permissions and disconnect the app on GitHub.
              </p>
            </div>
            <div className="row">
              <button
                className="quiet"
                disabled={loading}
                onClick={() => setVersion((v) => v + 1)}
              >
                <Icon name="refresh" /> Refresh access
              </button>
              <a
                className="quiet"
                href="https://github.com/settings/installations"
                target="_blank"
                rel="noreferrer"
              >
                Manage access <Icon name="external" />
              </a>
            </div>
          </section>
          <section>
            <div className="setting">
              <div>
                <h2>Authorized Repositories</h2>
                <p>Available in the new task picker.</p>
              </div>
              <a className="quiet" href="/github/connect">
                <Icon name="plus" /> Add repository
              </a>
            </div>
            {loading ? (
              <p role="status">Finding repositories…</p>
            ) : error ? (
              <p className="notice error" role="alert">
                {error}
              </p>
            ) : (
              !repos.length && <p>No repositories connected.</p>
            )}
            {repos.map((repo) => (
              <div className="setting" key={repo.id}>
                <div className="row">
                  <Icon name="folder" size={18} />
                  <div>
                    <span>{repo.fullName}</span>
                    <p>
                      {repo.private ? "Private" : "Public"} · Default branch ·{" "}
                      {repo.defaultBranch}
                    </p>
                  </div>
                </div>
                <a
                  className="quiet"
                  href={"https://github.com/" + repo.fullName}
                  target="_blank"
                  rel="noreferrer"
                >
                  View <Icon name="external" />
                </a>
              </div>
            ))}
          </section>
        </>
      )}
      {!!settings.hidden.length && (
        <section>
          <h2>Hidden projects</h2>
          {settings.hidden.map((name) => (
            <div key={name} className="setting">
              {name}
              <button
                className="quiet"
                onClick={() =>
                  save({ hidden: settings.hidden.filter((n) => n !== name) })
                }
              >
                Show in sidebar
              </button>
            </div>
          ))}
        </section>
      )}
    </>
  );
}
