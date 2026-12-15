// Uses a disposable networked importer to produce a credential-free Git checkpoint for the offline coding sandbox.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DockerSandbox } from "../sandbox/docker.js";
import { dockerCommand } from "../sandbox/process.js";
import type { RepositorySource } from "./repositories.js";
import { HttpError } from "../db/repository.js";

export type ImportRepository = (source: RepositorySource, token: string | undefined, destination: string) => Promise<void>;
export const importRepository: ImportRepository = async (source, token, destination) => {
  const importer = await DockerSandbox.create(undefined, { empty: true, githubImporter: true });
  try {
    try {
      await dockerCommand(["exec", "-i", importer.name, "node", "/opt/zuse-tools/github-import.ts"], {
        input: JSON.stringify({ operation: "clone", fullName: source.fullName, branch: source.baseBranch, sha: source.baseSha, token }),
        timeoutMs: 300000, maxBytes: 8192,
      });
    } finally { await dockerCommand(["network", "disconnect", "bridge", importer.name]); }
    await dockerCommand(["exec", "-i", importer.name, "node", "/opt/zuse-tools/github-import.ts"], {
      input: JSON.stringify({ operation: "checkout", sha: source.baseSha, taskBranch: source.taskBranch }), timeoutMs: 120000, maxBytes: 8192,
    });
    await dockerCommand(["exec", importer.name, "node", "/opt/zuse-tools/review.ts", "validate"], { timeoutMs: 120000 });
    await importer.checkpoint(destination);
  } catch {
    // Never propagate Git diagnostics containing any upstream credentials or authorization headers.
    throw new HttpError(502, "GitHub import failed. Check installation access, repository size and whether the branch changed; retry selecting the repository.");
  } finally { await importer.dispose(); }
};
export async function withRepositoryArchive<T>(source: RepositorySource, token: string | undefined, action: (archive: string) => Promise<T>, importer: ImportRepository = importRepository) {
  const directory = await mkdtemp(join(tmpdir(), "zuse-github-import-"));
  try {
    const archive = join(directory, "repository.tar");
    await importer(source, token, archive);
    return await action(archive);
  } finally { await rm(directory, { recursive: true, force: true }); }
}
