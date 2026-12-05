// Resolves canonical repositories and branches, intersecting user access with installation permissions before minting read-only credentials.
import { HttpError } from "../db/repository.js";
import { GitHubAuth } from "./auth.js";
import { GitHubClient, GitHubError } from "./client.js";

export interface RepositorySource {
  kind: "github"; repoId: number; fullName: string; private: boolean;
  installationId: number | null; baseBranch: string; baseSha: string; taskBranch?: string;
}
export interface RepositorySelection { fullName: string; installationId?: number; branch?: string }
export function repositoryName(value: string) {
  if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_.-]{1,100}$/.test(value) || value.split("/")[1] === "." || value.split("/")[1] === "..")
    throw new HttpError(400, "Use a GitHub owner/repository name, not a clone URL.");
  return value;
}
export function branchName(value: string) {
  if (typeof value !== "string" || !value || value.length > 200 || /[\x00-\x20\x7f~^:?*\[\\]/.test(value) || value.startsWith("-") ||
      value.startsWith("/") || value.startsWith("refs/") || value.endsWith("/") || value.endsWith(".") ||
      value.includes("..") || value.includes("@{") || value.includes("//") || value === "@" ||
      value.split("/").some((part) => part.startsWith(".") || part.endsWith(".lock")))
    throw new HttpError(400, "Invalid Git branch name.");
  return value;
}
const pageQuery = (page: number) => {
  if (!Number.isSafeInteger(page) || page < 1 || page > 100) throw new HttpError(400, "Page must be between 1 and 100.");
  return `per_page=100&page=${page}`;
};
export class GitHubRepositories {
  constructor(readonly auth: GitHubAuth, readonly client: GitHubClient) {}
  async installations(owner: string, page = 1) {
    const result = await this.client.rest(`/user/installations?${pageQuery(page)}`, await this.auth.userToken(owner));
    if (!Array.isArray(result.installations)) throw new HttpError(502, "Invalid GitHub installation list.");
    return { installations: result.installations.filter((item: any) => String(item.app_id) === this.client.settings.appId && !item.suspended_at)
      .map((item: any) => ({ id: item.id, account: item.account?.login, repositorySelection: item.repository_selection })),
      nextPage: result.installations.length === 100 ? page + 1 : null };
  }
  private async installation(id: number, signal?: AbortSignal) {
    if (!Number.isSafeInteger(id) || id < 1) throw new HttpError(400, "Invalid installation ID.");
    const app = await this.client.rest(`/app/installations/${id}`, this.client.jwt(), undefined, signal);
    if (String(app.app_id) !== this.client.settings.appId || app.suspended_at || !["read", "write"].includes(app.permissions?.contents))
      throw new HttpError(403, "GitHub App installation is suspended or lacks repository contents access.");
  }
  async repositories(owner: string, installation: number, page = 1) {
    await this.installation(installation);
    const result = await this.client.rest(`/user/installations/${installation}/repositories?${pageQuery(page)}`, await this.auth.userToken(owner));
    if (!Array.isArray(result.repositories)) throw new HttpError(502, "Invalid GitHub repository list.");
    return { repositories: result.repositories.map((repo: any) => ({ id: repo.id, fullName: repo.full_name, private: repo.private,
      defaultBranch: repo.default_branch, canPush: repo.permissions?.push === true })), nextPage: result.repositories.length === 100 ? page + 1 : null };
  }
  private async access(owner: string, selection: RepositorySelection, credential: boolean, signal = AbortSignal.timeout(30000)) {
    const fullName = repositoryName(selection.fullName), userToken = await this.auth.userToken(owner);
    let repo: any;
    try { repo = await this.client.rest(`/repos/${fullName}`, userToken, undefined, signal); }
    catch (error) {
      if (!(error instanceof GitHubError && error.upstreamStatus === 404)) throw error;
      repo = await this.client.rest(`/repos/${fullName}`, undefined, undefined, signal);
      if (repo.private !== false) throw new HttpError(403, "Repository access is not authorized.");
    }
    if (!Number.isSafeInteger(repo.id) || repo.id < 1 || typeof repo.private !== "boolean" || typeof repo.full_name !== "string")
      throw new HttpError(502, "Invalid GitHub repository identity.");
    repositoryName(repo.full_name);
    let token: string | undefined;
    const installation = selection.installationId;
    if (repo.private || installation !== undefined) {
      if (installation === undefined) throw new HttpError(403, "Select an authorized GitHub App installation for a private repository.");
      await this.installation(installation, signal);
      let found = false;
      for (let page = 1; page <= 100; page++) {
        signal.throwIfAborted();
        const result = await this.client.rest(`/user/installations/${installation}/repositories?${pageQuery(page)}`, userToken, undefined, signal);
        if (!Array.isArray(result.repositories)) throw new HttpError(502, "Invalid GitHub repository list.");
        const match = result.repositories.find((item: any) => item.id === repo.id);
        if (match) { found = match.permissions?.pull === true; break; }
        if (result.repositories.length < 100) break;
      }
      if (!found) throw new HttpError(403, "The user and GitHub App installation do not both have repository read access.");
      if (credential) {
        const grant = await this.client.rest(`/app/installations/${installation}/access_tokens`, this.client.jwt(), {
          repository_ids: [repo.id], permissions: { contents: "read" },
        }, signal);
        if (typeof grant.token !== "string" || !grant.token || grant.permissions?.contents !== "read" ||
            !Number.isFinite(Date.parse(grant.expires_at)) || Date.parse(grant.expires_at) < Date.now() + 60000)
          throw new HttpError(502, "GitHub did not issue a scoped read credential.");
        token = grant.token;
      } else token = userToken;
    }
    return { repo, token };
  }
  async branches(owner: string, selection: RepositorySelection, page = 1) {
    const { repo, token } = await this.access(owner, selection, false);
    const result = await this.client.rest(`/repos/${repo.full_name}/branches?${pageQuery(page)}`, token);
    if (!Array.isArray(result)) throw new HttpError(502, "Invalid GitHub branch list.");
    return { branches: result.map((branch: any) => ({ name: branch.name, sha: branch.commit?.sha, protected: branch.protected })), nextPage: result.length === 100 ? page + 1 : null };
  }
  async select(owner: string, selection: RepositorySelection) {
    const { repo, token } = await this.access(owner, selection, true);
    const branch = branchName(selection.branch ?? repo.default_branch ?? "");
    const ref = await this.client.rest(`/repos/${repo.full_name}/branches/${encodeURIComponent(branch)}`, token);
    if (ref.name !== branch || typeof ref.commit?.sha !== "string" || !/^[0-9a-f]{40}$/.test(ref.commit.sha))
      throw new HttpError(502, "GitHub returned an invalid branch revision.");
    const source: RepositorySource = { kind: "github", repoId: repo.id, fullName: repo.full_name, private: repo.private,
      installationId: selection.installationId ?? null, baseBranch: branch, baseSha: ref.commit.sha };
    return { source, token };
  }
  async recheck(owner: string, source: RepositorySource, signal?: AbortSignal) {
    const { repo } = await this.access(owner, { fullName: source.fullName, ...(source.installationId ? { installationId: source.installationId } : {}) }, false, signal);
    if (repo.id !== source.repoId) throw new HttpError(403, "Repository identity changed; connect the repository again.");
  }
}
