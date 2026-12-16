// Managed npm operates on the persistent workspace. A marker is only a cache
// hint and is never used to authorize a request or select a destination.
import { access, constants, lstat, readFile, rm, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { source } from "./limits.ts";

const marker = "node_modules/.zuse-installed";
async function read(path: string, optional = false) {
  const stat = await lstat(path).catch(error => {
    if (optional && error.code === "ENOENT") return;
    throw error;
  });
  if (!stat) return;
  if (!stat.isFile() || stat.size > source.file) throw new Error("npm inputs must be regular files up to 16 MiB.");
  return readFile(path, "utf8");
}

async function key() {
  const hash = createHash("sha256").update(JSON.stringify([process.version, process.arch, process.argv[3]]));
  for (const path of ["package.json", "package-lock.json", ".npmrc", "node_modules/.package-lock.json"]) {
    const data = await read(path, true);
    hash.update(path + ":" + (data?.length ?? -1) + ":").update(data ?? "");
  }
  return hash.digest("hex");
}

async function valid() {
  if (await read(marker, true) !== await key()) return false;
  const pkg = JSON.parse((await read("package.json"))!);
  const lock = JSON.parse((await read("package-lock.json"))!);
  for (const name of Object.keys({ ...pkg.dependencies, ...pkg.devDependencies })) {
    if (Object.hasOwn(pkg.optionalDependencies ?? {}, name)) continue;
    if (!/^(?:@[a-z0-9._-]+\/)?[a-z0-9_~-][a-z0-9._~-]*$/i.test(name)) return false;
    const local = JSON.parse((await read("node_modules/" + name + "/package.json"))!);
    const expected = lock.packages?.["node_modules/" + name]?.version;
    if (expected && expected !== local.version) return false;
    const bins = typeof local.bin === "string" ? [local.name.split("/").pop()] : Object.keys(local.bin ?? {});
    for (const bin of bins) await access("node_modules/.bin/" + bin, constants.X_OK);
  }
  return true;
}

try {
  const op = process.argv[2];
  if (op === "inspect") {
    if (await read("npm-shrinkwrap.json", true) !== undefined) throw new Error("Use package-lock.json instead of npm-shrinkwrap.json for managed installs.");
    const lock = await read("package-lock.json", true);
    process.stdout.write(JSON.stringify({ manifest: JSON.parse((await read("package.json"))!), lockfile: lock === undefined ? undefined : JSON.parse(lock) }));
  } else if (op === "check") {
    process.stdout.write(await valid().catch(() => false) ? "ready" : "missing");
  } else if (op === "invalidate") {
    await rm(marker, { force: true });
  } else if (op === "mark") {
    await rm(marker, { force: true });
    await writeFile(marker, await key(), { flag: "wx" });
  } else throw new Error("Unknown dependency operation.");
} catch (error) {
  process.stderr.write(error instanceof Error ? error.message : "Dependency check failed.");
  process.exitCode = 1;
}
