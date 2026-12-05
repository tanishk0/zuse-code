// Resolves publishing destinations and intersects current user permissions with scoped GitHub App write grants.
import { HttpError } from "../db/repository.js";
import { GitHubRepositories, repositoryName, type RepositorySource } from "../github/repositories.js";
import { GitHubError } from "../github/client.js";
import type { PublishPlan } from "../review/types.js";

export class PublishingGitHub {
  constructor(readonly github: GitHubRepositories) {}
  get client() { return this.github.client; }
  async profile(owner: string) {
    const token = await this.github.auth.userToken(owner), user = await this.client.rest("/user", token);
    if (typeof user.login !== "string" || !/^[A-Za-z0-9-]+$/.test(user.login)) throw new HttpError(502, "Invalid GitHub identity.");
    return { token, login: user.login as string };
  }
  async optionalRepository(name: string, token: string) {
    repositoryName(name);
    try { return await this.client.rest(`/repos/${name}`, token); }
    catch (error) { if (error instanceof GitHubError && error.upstreamStatus === 404) return undefined; throw error; }
  }
  async destination(owner: string, source: RepositorySource, mode: "direct" | "fork", installationId: number, forkName?: string, workflows = false) {
    await this.github.recheck(owner, source);
    const { token, login } = await this.profile(owner), upstream = await this.client.rest(`/repos/${source.fullName}`, token);
    if (upstream.id !== source.repoId) throw new HttpError(409, "Upstream repository identity changed.");
    const destination = mode === "direct" ? source.fullName : repositoryName(`${login}/${forkName ?? source.fullName.split("/")[1]}`);
    if (mode === "fork" && destination.toLowerCase() === source.fullName.toLowerCase()) throw new HttpError(400, "A fork destination must differ from the upstream repository.");
    const repo = mode === "direct" ? upstream : await this.optionalRepository(destination, token);
    if (mode === "direct" && !source.private && upstream.owner?.type === "User" && upstream.owner?.login?.toLowerCase() !== login.toLowerCase())
      throw new HttpError(403, "Use a fork for another user's public repository.");
    if (repo) {
      if (mode === "fork" && (!repo.fork || (repo.parent?.id !== source.repoId && repo.source?.id !== (upstream.source?.id ?? source.repoId)))) throw new HttpError(403, "Destination is not a fork of the selected upstream.");
      await this.writeAccess(owner, destination, repo.id, installationId, undefined, false, workflows);
    } else {
      if (upstream.allow_forking === false) throw new HttpError(403, "GitHub does not permit forking this repository.");
      const install = await this.client.rest(`/app/installations/${installationId}`, this.client.jwt());
      if (String(install.app_id) !== this.client.settings.appId || install.suspended_at || install.account?.login?.toLowerCase() !== login.toLowerCase() || install.repository_selection !== "all" || install.permissions?.contents !== "write")
        throw new HttpError(403, "Creating a fork requires this App installed on your account with all-repository access and Contents write permission.");
      if (workflows && install.permissions?.workflows !== "write") throw new HttpError(403, "This revision changes GitHub Actions workflows; grant the App Workflows write permission or export a patch.");
      // GitHub requires source installation access even for public fork creation through an App.
      await this.client.rest(`/repos/${source.fullName}/installation`, this.client.jwt());
    }
    return { destination: repo?.full_name ?? destination, destinationId: repo?.id ?? null, createFork: !repo };
  }
  async writeAccess(owner: string, fullName: string, repoId: number, installationId: number, signal?: AbortSignal, mint = true, workflows = false) {
    const userToken = await this.github.auth.userToken(owner);
    const repo = await this.client.rest(`/repos/${repositoryName(fullName)}`, userToken, undefined, signal);
    if (repo.id !== repoId || repo.permissions?.push !== true || repo.archived || repo.disabled) throw new HttpError(403, "Current user cannot publish to this repository.");
    const install = await this.client.rest(`/app/installations/${installationId}`, this.client.jwt(), undefined, signal);
    if (String(install.app_id) !== this.client.settings.appId || install.suspended_at || install.permissions?.contents !== "write" || install.permissions?.pull_requests !== "write")
      throw new HttpError(403, "Publishing requires an active GitHub App installation with Contents and Pull requests write permissions.");
    if (workflows && install.permissions?.workflows !== "write") throw new HttpError(403, "This revision changes GitHub Actions workflows; grant the App Workflows write permission or export a patch.");
    let found = false;
    for (let page = 1; page <= 100; page++) {
      const result = await this.client.rest(`/user/installations/${installationId}/repositories?per_page=100&page=${page}`, userToken, undefined, signal);
      if (!Array.isArray(result.repositories)) throw new HttpError(502, "Invalid GitHub repository list.");
      const match = result.repositories.find((item: any) => item.id === repoId);
      if (match) { found = match.permissions?.push === true; break; }
      if (result.repositories.length < 100) break;
    }
    if (!found) throw new HttpError(403, "The user and App installation do not both have publishing access.");
    if (!mint) return { token: userToken, userToken };
    const grant = await this.client.rest(`/app/installations/${installationId}/access_tokens`, this.client.jwt(), {
      repository_ids: [repoId], permissions: { contents: "write", pull_requests: "write", ...(workflows ? { workflows: "write" } : {}) },
    }, signal);
    if (!grant.token || grant.permissions?.contents !== "write" || grant.permissions?.pull_requests !== "write" || (workflows && grant.permissions?.workflows !== "write")) throw new HttpError(502, "GitHub did not issue a scoped publishing credential.");
    return { token: grant.token as string, userToken };
  }
  async branch(plan: PublishPlan, token: string, signal?: AbortSignal): Promise<string | null> {
    try {
      const ref = await this.client.rest(`/repos/${plan.destination}/git/ref/heads/${encodeURIComponent(plan.branch)}`, token, undefined, signal);
      if (!/^[0-9a-f]{40}$/.test(ref.object?.sha)) throw new HttpError(502, "Invalid remote branch revision.");
      return ref.object.sha;
    } catch (error) { if (error instanceof GitHubError && error.upstreamStatus === 404) return null; throw error; }
  }
}
