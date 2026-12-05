// Selects authorized repositories or public GitHub names, branches and the actual configured model before creating a session.
import { useEffect, useState } from "react";
import { allPages, api } from "./api";
import { Icon } from "./icons";
import type { Installation, Repo, Session, User } from "./types";

function repositoryName(raw: string) {
  const value = raw
    .trim()
    .replace(/^https:\/\/github\.com\//i, "")
    .replace(/\/$/, "")
    .replace(/\.git$/, "");
  if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,100}$/.test(value))
    throw new Error("Enter a GitHub owner/repository or repository URL.");
  return value;
}
export function NewSession({
  user,
  created,
}: {
  user: User;
  created: (session: Session, instruction: string) => void;
}) {
  const [models, setModels] = useState<{ id: string; name: string }[]>([]),
    [model, setModel] = useState("");
  const [installations, setInstallations] = useState<Installation[]>([]),
    [installation, setInstallation] = useState("");
  const [repos, setRepos] = useState<Repo[]>([]),
    [repo, setRepo] = useState(""),
    [publicRepo, setPublicRepo] = useState("");
  const [branches, setBranches] = useState<{ name: string }[]>([]),
    [branch, setBranch] = useState("");
  const [workspaces, setWorkspaces] = useState<{ id: string }[]>([]),
    [workspace, setWorkspace] = useState("");
  const [instruction, setInstruction] = useState(""),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [discovering, setDiscovering] = useState(false);
  const isPublic = installation === "",
    name = isPublic ? publicRepo : repo;
  const [loadedName, setLoadedName] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const choices = await api<{ id: string; name: string }[]>(
          "/models",
          "GET",
          undefined,
          controller.signal,
        );
        setModels(choices);
        setModel(choices[0]?.id ?? "");
        if (user.development) {
          const list = await api<{ id: string }[]>(
            "/workspaces",
            "GET",
            undefined,
            controller.signal,
          );
          setWorkspaces(list);
          setWorkspace(list[0]?.id ?? "");
        } else
          setInstallations(
            await allPages<Installation>(
              "/github/installations",
              "installations",
              controller.signal,
            ),
          );
      } catch (e) {
        if (!controller.signal.aborted) setError((e as Error).message);
      }
    })();
    return () => controller.abort();
  }, [user.development]);
  useEffect(() => {
    if (user.development) return;
    let controller: AbortController | undefined;
    const refreshConnections = () => {
      controller?.abort();
      controller = new AbortController();
      const signal = controller.signal;
      void allPages<Installation>(
        "/github/installations",
        "installations",
        signal,
      )
        .then((values) => {
          if (!signal.aborted) setInstallations(values);
        })
        .catch((e) => {
          if (!signal.aborted) setError((e as Error).message);
        });
    };
    const restored = (event: PageTransitionEvent) => {
      if (event.persisted) refreshConnections();
    };
    window.addEventListener("focus", refreshConnections);
    window.addEventListener("pageshow", restored);
    return () => {
      controller?.abort();
      window.removeEventListener("focus", refreshConnections);
      window.removeEventListener("pageshow", restored);
    };
  }, [user.development]);
  useEffect(() => {
    setRepos([]);
    setRepo("");
    setBranches([]);
    setBranch("");
    if (!installation) return;
    const controller = new AbortController();
    setDiscovering(true);
    void allPages<Repo>(
      `/github/installations/${installation}/repositories`,
      "repositories",
      controller.signal,
    )
      .then(setRepos)
      .catch((e) => {
        if (!controller.signal.aborted) setError((e as Error).message);
      })
      .finally(() => {
        if (!controller.signal.aborted) setDiscovering(false);
      });
    return () => controller.abort();
  }, [installation]);
  async function loadBranches() {
    setError("");
    setDiscovering(true);
    setBranches([]);
    setBranch("");
    try {
      const fullName = repositoryName(name);
      const list = await allPages<{ name: string }>(
        `/github/branches?fullName=${encodeURIComponent(fullName)}${installation ? `&installationId=${installation}` : ""}`,
        "branches",
      );
      setBranches(list);
      setLoadedName(fullName);
      setBranch(
        list.find(
          (b) =>
            b.name ===
            repos.find((r) => r.fullName === fullName)?.defaultBranch,
        )?.name ??
          list.find((b) => b.name === "main")?.name ??
          list[0]?.name ??
          "",
      );
      if (!list.length) setError("This repository has no branches.");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setDiscovering(false);
    }
  }
  async function submit(event: React.SubmitEvent) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      if (!user.development && repositoryName(name) !== loadedName)
        throw new Error(
          "Load branches for the selected repository before starting.",
        );
      const title = instruction.trim().slice(0, 90) || "New session";
      const session = await api<Session>("/sessions", "POST", {
        title,
        ...(user.development
          ? { workspace }
          : {
              repository: {
                fullName: repositoryName(name),
                branch,
                ...(installation
                  ? { installationId: Number(installation) }
                  : {}),
              },
            }),
      });
      created(session, instruction.trim());
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  }
  return (
    <div className="home">
      <div className="home-heading">
        <div className="eyebrow">ZUSE CODE / WORKSPACE</div>
        <h1>What are we building?</h1>
        <p className="muted">
          A fresh workspace. Your repository. An agent ready to work.
        </p>
      </div>
      <form
        onSubmit={(e) => {
          void submit(e);
        }}
        className="new-task"
      >
        <div className="source-fields">
          {user.development ? (
            <label>
              Workspace
              <select
                value={workspace}
                onChange={(e) => setWorkspace(e.target.value)}
                required
              >
                <option value="" disabled>
                  Select workspace
                </option>
                {workspaces.map((w) => (
                  <option key={w.id}>{w.id}</option>
                ))}
              </select>
            </label>
          ) : (
            <>
              <div className="row spread">
                <label className="grow">
                  GitHub connection
                  <select
                    value={installation}
                    onChange={(e) => setInstallation(e.target.value)}
                  >
                    <option value="">Public repository</option>
                    {installations.map((i) => (
                      <option key={i.id} value={i.id}>
                        {i.account}
                      </option>
                    ))}
                  </select>
                </label>
                <a className="button quiet connect-link" href="/github/connect">
                  <Icon name="github" />
                  Connect GitHub
                </a>
              </div>
              <div className="row">
                <label className="grow">
                  Repository
                  {isPublic ? (
                    <input
                      value={publicRepo}
                      onChange={(e) => {
                        setPublicRepo(e.target.value);
                        setBranches([]);
                        setBranch("");
                      }}
                      placeholder="owner/repository or GitHub URL"
                      required
                    />
                  ) : (
                    <select
                      value={repo}
                      onChange={(e) => {
                        setRepo(e.target.value);
                        setBranches([]);
                        setBranch("");
                      }}
                      required
                    >
                      <option value="">Select repository</option>
                      {repos.map((r) => (
                        <option key={r.id} value={r.fullName}>
                          {r.fullName}
                          {r.private ? " · private" : ""}
                        </option>
                      ))}
                    </select>
                  )}
                </label>
                <button
                  className="quiet align-end"
                  type="button"
                  onClick={() => {
                    void loadBranches();
                  }}
                  disabled={!name || discovering}
                >
                  {discovering ? "Loading…" : "Load branches"}
                </button>
              </div>
              <label>
                Branch
                <select
                  value={branch}
                  onChange={(e) => setBranch(e.target.value)}
                  required
                  disabled={!branches.length}
                >
                  <option value="">Select branch</option>
                  {branches.map((b) => (
                    <option key={b.name}>{b.name}</option>
                  ))}
                </select>
              </label>
            </>
          )}
        </div>
        <div className="composer home-composer">
          <textarea
            aria-label="Task instruction"
            placeholder="Describe a task, fix a bug, or ask about your code…"
            rows={4}
            maxLength={32000}
            value={instruction}
            onChange={(e) => setInstruction(e.target.value)}
            disabled={busy}
          />
          <div className="composer-footer">
            <select
              aria-label="Model"
              className="model-select"
              value={model}
              onChange={(e) => setModel(e.target.value)}
              disabled={busy}
            >
              {models.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name}
                </option>
              ))}
            </select>
            <button
              className="primary"
              disabled={
                busy || !model || (user.development ? !workspace : !branch)
              }
              type="submit"
            >
              {busy ? "Preparing workspace…" : "Start session"}
              <Icon name="arrow" />
            </button>
          </div>
        </div>
        {models.length === 1 && (
          <p className="hint">One model is enabled on this deployment.</p>
        )}
        {error && (
          <p className="notice error" role="alert">
            {error}
          </p>
        )}
      </form>
      <div className="home-footnote">
        <Icon name="branch" />
        <span>
          Each session gets its own isolated repository copy.
          <br />
          Changes stay private until you approve publishing.
        </span>
      </div>
    </div>
  );
}
