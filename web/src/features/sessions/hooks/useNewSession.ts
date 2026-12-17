import { useTextDraft } from "../../settings/preferences";
import { useChatImages } from "../components/ChatImages";
import { useEffect, useRef, useState } from "react";
import { allPages, api } from "../../../lib/api";
import type { Installation, Repo, Session, User } from "../../../types";

type Issue = { number: number; title: string };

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
  created: (session: Session, instruction: string, images: string[]) => void,
  source?: Session,
) {
  const draft = useChatImages();
  const [models, setModels] = useState<{ id: string; name: string }[]>([]),
    [model, setModel] = useState("");
  const [installations, setInstallations] = useState<Installation[]>([]),
    [installation, setInstallation] = useState(
      String(source?.repository?.installationId ?? ""),
    );
  const [repos, setRepos] = useState<Repo[]>([]),
    [repo, setRepo] = useState(""),
    [publicRepo, setPublicRepo] = useState(
      source?.repository?.installationId
        ? ""
        : (source?.repository?.fullName ?? ""),
    );
  const [branches, setBranches] = useState<{ name: string }[]>([]),
    [branch, setBranch] = useState("");
  const [workspaces, setWorkspaces] = useState<{ id: string }[]>([]),
    [workspace, setWorkspace] = useState("");
  const [instruction, setInstruction] = useTextDraft(
      "new." + (source?.repository?.fullName ?? source?.workspace_ref ?? ""),
    ),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [loadingRepos, setLoadingRepos] = useState(false),
    [loadingBranches, setLoadingBranches] = useState(false);
  const isPublic = installation === "",
    name = isPublic ? publicRepo : repo;
  const branchRequest = useRef<AbortController | null>(null);
  const issueRequest = useRef<AbortController | null>(null);
  const [issues, setIssues] = useState<Issue[]>([]);
  const [issue, setIssue] = useState<Issue>();
  const [nextPage, setNextPage] = useState<number | null>(1);
  const [loadingIssues, setLoadingIssues] = useState(false);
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
          setWorkspace(
            list.find((w) => w.id === source?.workspace_ref)?.id ??
              list[0]?.id ??
              "",
          );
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
    setLoadingRepos(!!installation);
    if (!installation) return;
    const controller = new AbortController();
    void allPages<Repo>(
      `/github/installations/${installation}/repositories`,
      "repositories",
      controller.signal,
    )
      .then((list) => {
        if (!controller.signal.aborted) {
          setRepos(list);
          if (String(source?.repository?.installationId) === installation)
            setRepo(
              list.find((r) => r.fullName === source?.repository?.fullName)
                ?.fullName ?? "",
            );
        }
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError((e as Error).message);
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoadingRepos(false);
      });
    return () => controller.abort();
  }, [installation]);
  useEffect(() => {
    setBranches([]);
    setBranch("");
    setLoadingBranches(false);
    setError("");
    setIssue(undefined);
    setIssues([]);
    setNextPage(1);
    setLoadingIssues(false);
    branchRequest.current = null;
    const timer = setTimeout(() => {
      if (!name || branchRequest.current) return;
      try {
        repositoryName(name);
      } catch {
        return;
      }
      void loadBranches();
    }, 600);
    return () => {
      clearTimeout(timer);
      branchRequest.current?.abort();
      issueRequest.current?.abort();
    };
  }, [installation, name]);
  async function loadIssues() {
    if (!nextPage || loadingIssues) return;
    const controller = new AbortController();
    issueRequest.current = controller;
    setLoadingIssues(true);
    setError("");
    try {
      const params = new URLSearchParams({
        fullName: repositoryName(name),
        page: String(nextPage),
      });
      if (installation) params.set("installationId", installation);
      const result = await api<{ issues: Issue[]; nextPage: number | null }>(
        `/github/issues?${params}`,
        "GET",
        undefined,
        controller.signal,
      );
      if (controller.signal.aborted) return;
      setIssues((old) => [
        ...new Map(
          [...old, ...result.issues].map((i) => [i.number, i]),
        ).values(),
      ]);
      setNextPage(result.nextPage);
    } catch (e) {
      if (!controller.signal.aborted) setError((e as Error).message);
    } finally {
      if (!controller.signal.aborted) setLoadingIssues(false);
    }
  }
  async function loadBranches() {
    branchRequest.current?.abort();
    const controller = new AbortController();
    branchRequest.current = controller;
    setError("");
    setLoadingBranches(true);
    setBranches([]);
    setBranch("");
    try {
      const fullName = repositoryName(name);
      const list = await allPages<{ name: string }>(
        `/github/branches?fullName=${encodeURIComponent(fullName)}${installation ? `&installationId=${installation}` : ""}`,
        "branches",
        controller.signal,
      );
      if (controller.signal.aborted) return;
      setBranches(list);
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
      if (!controller.signal.aborted) setError((e as Error).message);
    } finally {
      if (!controller.signal.aborted) setLoadingBranches(false);
    }
  }
  async function submit(event: React.SubmitEvent) {
    event.preventDefault();
    if (busy || draft.reading) return;
    setBusy(true);
    setError("");
    try {
      if (!user.development && !branch)
        throw new Error(
          "Load branches for the selected repository before starting.",
        );
      const task =
        instruction.trim() ||
        (issue ? `Fix GitHub issue #${issue.number} and test the change.` : "");
      const title =
        (issue ? `#${issue.number} ${issue.title}` : task).slice(0, 90) ||
        "New session";
      const { issueContext, ...session } = await api<
        Session & { issueContext?: string }
      >("/sessions", "POST", {
        title,
        ...(user.development
          ? { workspace }
          : {
              repository: {
                fullName: repositoryName(name),
                branch,
                ...(issue && { issueNumber: issue.number }),
                ...(installation
                  ? { installationId: Number(installation) }
                  : {}),
              },
            }),
      });
      const prompt = issueContext
        ? (task + "\n\n" + issueContext).slice(0, 32000)
        : task;
      setInstruction("");
      created(session, prompt, draft.images);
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
    draft,
    instruction,
    setInstruction,
    error,
    busy,
    loadingRepos,
    loadingBranches,
    isPublic,
    name,
    loadBranches,
    issues,
    issue,
    setIssue,
    nextPage,
    loadingIssues,
    loadIssues,
    submit,
  };
}
export type NewSessionForm = ReturnType<typeof useNewSession>;
