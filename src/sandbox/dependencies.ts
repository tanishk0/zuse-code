// Only package bytes enter Docker. npm resolves and extracts in /workspace.
import { manifestBytes } from "../../docker/sandbox/limits.js";
import { dockerCommand } from "./process.js";
import { startEgress } from "./egress.js";
import { dependencyInput, type DependencyOptions } from "./dependency-policy.js";
import type { ShellGateway } from "./shell.js";

const registry = "registry.npmjs.org";

export async function dependencyState(container: string, action: "mark" | "check" | "inspect" | "invalidate", options: DependencyOptions, signal?: AbortSignal) {
  const raw = await dockerCommand(["exec", container, "node", "/opt/zuse-tools/dependencies.ts",
    action, options.legacyPeerDeps ? "legacy" : "default"], { signal, maxBytes: manifestBytes });
  return raw;
}

export async function provisionNpm(container: string, options: DependencyOptions, gateway: ShellGateway,
  signal: AbortSignal | undefined, progress: (text: string) => void) {
  const inspect = async () => dependencyInput(JSON.parse(await dependencyState(container, "inspect", options, signal)));
  const input = await inspect();
  if (!gateway.hosts.includes(registry))
    throw new Error("The workspace network policy does not allow the public npm registry.");
  const method = input.lockfile && !options.updateLockfile ? "ci" : "install";
  await dependencyState(container, "invalidate", options, signal);
  let requests = 0, last = performance.now();
  const proxy = await startEgress(container, {
    hosts: [registry],
    get(path, parent, send) {
      requests++;
      if (performance.now() - last > 10000) {
        last = performance.now();
        progress("npm is installing in /workspace. Registry requests: " + requests);
      }
      return gateway.get(path, parent, send);
    },
  });
  try {
    progress(`Downloading npm dependencies with npm ${method} directly into /workspace/node_modules. Scripts are disabled.`);
    signal?.throwIfAborted();
    await dockerCommand(["exec", "--workdir", "/workspace",
      "--env", "HTTPS_PROXY=" + proxy.env.HTTPS_PROXY,
      "--env", "NODE_EXTRA_CA_CERTS=" + proxy.env.NODE_EXTRA_CA_CERTS,
      container, "npm", method, "--registry=https://registry.npmjs.org", "--ignore-scripts",
      "--no-audit", "--no-fund", "--offline=false", "--prefer-offline", "--maxsockets=6",
      "--fetch-retries=1", "--fetch-timeout=120000", "--include=dev", "--package-lock=true",
      "--userconfig=/tmp/zuse-empty-user.npmrc", "--globalconfig=/tmp/zuse-empty-global.npmrc",
      ...(options.legacyPeerDeps ? ["--legacy-peer-deps"] : [])],
      { signal, timeoutMs: 600000, maxBytes: 2 * 1024 * 1024, onStdout: text => progress(text.trim()) });
  } finally { proxy.close(); }
  const after = await inspect();
  if (!after.lockfile || JSON.stringify(input.manifest) !== JSON.stringify(after.manifest))
    throw new Error("Package inputs changed or the npm lockfile is missing. Check package.json before retrying.");
}
