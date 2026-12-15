// Downloads only validated npm inputs, with no scripts/source/credentials, before an offline handoff.
import { createHash } from "node:crypto";
import { manifestBytes, source } from "../../docker/sandbox/limits.js";
import { DockerSandbox } from "./docker.js";
import { dockerCommand } from "./process.js";
import { copyDependencies } from "./dependency-transfer.js";
import { dependencyInput, validateLockfile, type DependencyOptions } from "./dependency-policy.js";

export async function provisionNpm(target: string, options: DependencyOptions, signal?: AbortSignal, progress: (text: string) => void = () => {}) {
  const raw = await dockerCommand(["exec", target, "node", "/opt/zuse-tools/dependencies.ts", "inspect"], { maxBytes: manifestBytes, signal });
  const input = dependencyInput(JSON.parse(raw));
  const useCi = !!input.lockfile && !options.updateLockfile;
  const fingerprint = createHash("sha256").update(JSON.stringify(input)).digest("hex");
  const helper = await DockerSandbox.create(undefined, { empty: true, dependencyInstaller: true });
  let disconnected = false;
  const abort = () => { void helper.dispose().catch(() => {}); };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    signal?.throwIfAborted();
    progress("Staging package manifests without project scripts or credentials.");
    await dockerCommand(["exec", "-i", helper.name, "node", "/opt/zuse-tools/dependencies.ts", "stage"], { input: JSON.stringify(input), signal });
    progress(`Downloading npm dependencies with ${useCi ? "npm ci" : "npm install"}; lifecycle scripts are disabled.`);
    await dockerCommand(["exec", "--user", "1000:1000", "--workdir", "/workspace", helper.name, "npm", useCi ? "ci" : "install",
      "--registry=https://registry.npmjs.org", "--ignore-scripts", "--no-audit", "--no-fund", "--offline=false", "--fetch-retries=1", "--fetch-timeout=120000",
      "--userconfig=/tmp/zuse-empty-user.npmrc", "--globalconfig=/tmp/zuse-empty-global.npmrc", ...(options.legacyPeerDeps ? ["--legacy-peer-deps"] : [])],
    { signal, timeoutMs: 600000, maxBytes: 2 * 1024 * 1024, onStdout: (text) => progress(text) });
    // Disconnect before package contents are copied into the coding environment or scripts run.
    await dockerCommand(["network", "disconnect", "bridge", helper.name]); disconnected = true;
    const lockfile = await dockerCommand(["exec", helper.name, "node", "/opt/zuse-tools/dependencies.ts", "lockfile"], { signal, maxBytes: source.file });
    const parsedLockfile: unknown = JSON.parse(lockfile);
    validateLockfile(parsedLockfile);
    // Re-read manifests: cancellation/fencing or concurrent edits must not install a stale tree.
    const current = await dockerCommand(["exec", target, "node", "/opt/zuse-tools/dependencies.ts", "inspect"], { signal, maxBytes: manifestBytes });
    if (createHash("sha256").update(JSON.stringify(dependencyInput(JSON.parse(current)))).digest("hex") !== fingerprint) throw new Error("Package manifests changed during installation; retry with the current files.");
    progress("Transferring dependencies into the offline workspace.");
    await dockerCommand(["exec", target, "node", "-e", "const fs=require('fs');for(const entry of fs.readdirSync('/workspace/node_modules'))fs.rmSync('/workspace/node_modules/'+entry,{recursive:true,force:true})"], { signal, timeoutMs: 60000 });
    await copyDependencies(helper.name, target, signal);
    // npm ci must not create a gratuitous lockfile diff. Newly resolved trees use npm's usual formatting.
    if (!useCi) await dockerCommand(["exec", "-i", target, "node", "/opt/zuse-tools/dependencies.ts", "write-lockfile"], { input: JSON.stringify(parsedLockfile, null, 2), signal });
    return { method: useCi ? "ci" : "install" };
  } catch (error) {
    if (error instanceof Error && /ENOSPC|no space left/i.test(error.message)) {
      const capacity = await dockerCommand(["exec", helper.name, "df", "-h", "/workspace", "/tmp"]).catch(() => "Provisioner capacity unavailable.");
      throw new Error(`${error.message}\nProvisioner capacity:\n${capacity}`);
    }
    throw error;
  } finally {
    signal?.removeEventListener("abort", abort);
    if (!disconnected) await dockerCommand(["network", "disconnect", "bridge", helper.name]).catch(() => {});
    await helper.dispose();
  }
}
