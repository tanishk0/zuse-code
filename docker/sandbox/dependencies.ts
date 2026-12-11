// Reads manifests or stages trusted inputs. It never runs source code or package lifecycle hooks.
import { lstat, readFile, writeFile } from "node:fs/promises";

async function json(path: string, optional = false) {
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink() || info.size > 8 * 1024 * 1024) throw new Error("Dependency manifest must be a regular file no larger than 8 MiB.");
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) { if (optional && (error as NodeJS.ErrnoException).code === "ENOENT") return undefined; throw error; }
}
try {
  if (process.argv[2] === "inspect") {
    process.stdout.write(JSON.stringify({ manifest: await json("/workspace/package.json"), lockfile: await json("/workspace/package-lock.json", true) }));
  } else if (process.argv[2] === "stage") {
    let input = "";
    for await (const chunk of process.stdin) { input += chunk; if (Buffer.byteLength(input) > 12 * 1024 * 1024) throw new Error("Dependency inputs are too large."); }
    const request = JSON.parse(input);
    await writeFile("/workspace/package.json", JSON.stringify(request.manifest, null, 2) + "\n");
    if (request.lockfile) await writeFile("/workspace/package-lock.json", JSON.stringify(request.lockfile, null, 2) + "\n");
  } else if (process.argv[2] === "lockfile") {
    process.stdout.write(JSON.stringify(await json("/workspace/package-lock.json")));
  } else if (process.argv[2] === "write-lockfile") {
    let input = ""; for await (const chunk of process.stdin) { input += chunk; if (Buffer.byteLength(input) > 8 * 1024 * 1024) throw new Error("Lockfile is too large."); }
    JSON.parse(input);
    await writeFile("/workspace/package-lock.json", input + "\n");
  } else throw new Error("Unknown dependency operation.");
} catch (error) { process.stderr.write(error instanceof Error ? error.message : "Dependency manifest operation failed."); process.exitCode = 1; }
