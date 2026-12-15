// Builds real Git checkpoint fixtures with binary, rename, mode, symlink and malicious-metadata changes for review tests.
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DockerSandbox } from "../../src/sandbox/docker.js";
import { dockerCommand } from "../../src/sandbox/process.js";
export async function reviewFixture() {
  const root = await mkdtemp(join(tmpdir(), "zuse-review-test-")), workspace = join(root, "fixture"); await mkdir(workspace);
  for (const [name, text] of Object.entries({ "README.md": "baseline\n", "change.txt": "old\n", "delete.txt": "remove\n", "rename.txt": "rename content\n".repeat(5), "mode.sh": "#!/bin/sh\necho test\n", ".gitignore": "ignored.txt\n" })) await writeFile(join(workspace, name), text);
  await writeFile(join(workspace, "binary.bin"), Buffer.from([0, 1, 2]));
  const initial = join(root, "initial.tar"), latest = join(root, "latest.tar");
  const baseline = await DockerSandbox.create(workspace); let baseSha = "";
  try {
    await baseline.execute("exec_command", { cmd: "git init -q -b main; git config user.name Fixture; git config user.email fixture@example.invalid; git add -A; GIT_AUTHOR_DATE=2026-01-01T00:00:00Z GIT_COMMITTER_DATE=2026-01-01T00:00:00Z git commit -qm baseline" });
    baseSha = (await dockerCommand(["exec", baseline.name, "git", "rev-parse", "HEAD"])).trim(); await baseline.checkpoint(initial);
  } finally { await baseline.dispose(); }
  const changed = await DockerSandbox.create(undefined, { archive: initial });
  try {
    await changed.execute("exec_command", { cmd: "printf 'changed\\n' > change.txt; rm delete.txt; mv rename.txt renamed.txt; printf added > added.txt; printf '\\0\\377\\2' > binary.bin; chmod +x mode.sh; ln -s change.txt link; printf ignored > ignored.txt; printf 'change.txt filter=evil\\n' > .gitattributes; git config filter.evil.clean 'touch /workspace/filter-ran'; printf '#!/bin/sh\\ntouch /workspace/hook-ran\\n' > .git/hooks/pre-commit; chmod +x .git/hooks/pre-commit; printf 'ref: refs/heads/invalid-agent-branch\\n' > .git/HEAD" });
    await changed.checkpoint(latest);
  } finally { await changed.dispose(); }
  return { root, workspace, initial, latest, baseSha, close: () => rm(root, { recursive: true, force: true }) };
}
