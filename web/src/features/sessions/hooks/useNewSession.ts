import { useEffect, useState } from "react";
import { allPages, api } from "../../../lib/api";
import type { Installation, Repo, Session, User } from "../../../types";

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

export function useNewSession(
  user: User,
  created: (session: Session, instruction: string) => void,
) {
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

  return {
    models,
    model,
    setModel,
    installations,
    installation,
    setInstallation,
    repos,
    repo,
    setRepo,
    publicRepo,
    setPublicRepo,
    branches,
    branch,
    setBranch,
    workspaces,
    workspace,
    setWorkspace,
    instruction,
    setInstruction,
    error,
    busy,
    discovering,
    isPublic,
    name,
    setBranches,
    loadBranches,
    submit,
  };
}
export type NewSessionForm = ReturnType<typeof useNewSession>;
