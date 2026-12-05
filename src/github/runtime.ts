// Constructs the trusted GitHub integration only when GitHub authentication is explicitly enabled.
import type { Pool } from "pg";
import { GitHubAuth } from "./auth.js";
import { GitHubClient } from "./client.js";
import { githubSettings } from "./config.js";
import { GitHubRepositories } from "./repositories.js";
export function authMode(env: NodeJS.ProcessEnv = process.env) {
  const mode = env.ZUSE_AUTH_MODE ?? "development";
  if (!["development", "github"].includes(mode) || (env.NODE_ENV === "production" && mode !== "github"))
    throw new Error("Use GitHub authentication in production; ZUSE_AUTH_MODE must be github or development.");
  return mode;
}
export async function githubRuntime(pool: Pool, env: NodeJS.ProcessEnv = process.env) {
  if (authMode(env) !== "github") return undefined;
  const client = new GitHubClient(await githubSettings(env));
  const auth = new GitHubAuth(pool, client);
  return { auth, repositories: new GitHubRepositories(auth, client) };
}
