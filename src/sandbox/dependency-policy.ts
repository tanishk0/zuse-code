// Only public npm registry dependencies enter the networked, script-free provisioning stage.
export interface DependencyInput { manifest: Record<string, unknown>; lockfile?: Record<string, unknown> }
export interface DependencyOptions { updateLockfile?: boolean; legacyPeerDeps?: boolean; force?: boolean }
const packageName = /^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+$/i;
function record(value: unknown): value is Record<string, unknown> { return !!value && typeof value === "object" && !Array.isArray(value); }
function spec(value: unknown) {
  if (typeof value !== "string" || !value.trim() || value.length > 300) throw new Error("Dependency versions must be npm registry versions or tags.");
  const alias = value.match(/^npm:((?:@[a-z0-9._-]+\/)?[a-z0-9._-]+)@(.+)$/i);
  if (alias) { spec(alias[2]); return; }
  if (!/^[a-z0-9*~^<>=|+ ._-]+$/i.test(value)) throw new Error("Git, URL, file and workspace dependencies are not supported by the public npm installer.");
}
function dependencyMap(value: unknown) {
  if (!record(value)) throw new Error("Invalid dependency map.");
  for (const [name, version] of Object.entries(value)) {
    if (!packageName.test(name) || name.length > 214 || name.startsWith(".")) throw new Error("Invalid npm dependency name.");
    spec(version);
  }
}
function overrides(value: unknown) {
  if (!record(value)) { if (typeof value === "string" && /^\$[a-z0-9@/._-]+$/i.test(value)) return; spec(value); return; }
  for (const [key, item] of Object.entries(value)) {
    if (key !== "." && !/^(?:@[a-z0-9._-]+\/)?[a-z0-9._-]+(?:@[a-z0-9*~^<>=|+ ._-]+)?$/i.test(key)) throw new Error("Unsupported npm override selector.");
    overrides(item);
  }
}
export function validateLockfile(value: unknown): asserts value is Record<string, unknown> {
  if (!record(value) || ![1, 2, 3].includes(Number(value.lockfileVersion))) throw new Error("Use an npm package-lock.json with lockfileVersion 1, 2 or 3.");
  function walk(item: unknown) {
    if (!record(item)) return;
    if (item.link === true) throw new Error("Linked/workspace dependencies are not supported by this installer.");
    if (typeof item.version === "string") spec(item.version);
    if ("resolved" in item) {
      if (typeof item.resolved !== "string") throw new Error("Invalid resolved dependency URL.");
      let url: URL; try { url = new URL(item.resolved); } catch { throw new Error("Only public npm registry package URLs are supported."); }
      if (url.protocol !== "https:" || url.hostname !== "registry.npmjs.org" || url.port || url.username || url.password || url.search || url.hash)
        throw new Error("Only HTTPS downloads from registry.npmjs.org are supported; private registries and arbitrary URLs are disabled.");
      if (typeof item.integrity !== "string" || !/^sha(?:1|256|384|512)-[a-z0-9+/=]+(?:\s+sha(?:1|256|384|512)-[a-z0-9+/=]+)*$/i.test(item.integrity)) throw new Error("Registry packages in the lockfile require integrity hashes.");
    }
    for (const child of Object.values(item)) if (record(child)) walk(child);
  }
  walk(value);
}
export function dependencyInput(value: unknown): DependencyInput {
  if (!record(value) || !record(value.manifest)) throw new Error("A valid root package.json is required.");
  const source = value.manifest;
  if (source.workspaces) throw new Error("This installer currently supports a single root npm project; npm workspaces are not supported yet.");
  const manifest: Record<string, unknown> = {};
  for (const key of ["name", "version", "private", "dependencies", "devDependencies", "optionalDependencies", "peerDependencies", "peerDependenciesMeta", "overrides", "engines"]) {
    if (source[key] !== undefined) manifest[key] = source[key];
  }
  if (source.name !== undefined && (typeof source.name !== "string" || !packageName.test(source.name))) throw new Error("Invalid root package name.");
  if (source.version !== undefined) spec(source.version);
  for (const key of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) if (source[key] !== undefined) dependencyMap(source[key]);
  if (source.overrides !== undefined) overrides(source.overrides);
  // Root scripts, .npmrc, extensions, Git metadata and all source files are deliberately absent.
  let lockfile: Record<string, unknown> | undefined;
  if (value.lockfile !== undefined) { validateLockfile(value.lockfile); lockfile = value.lockfile; }
  return { manifest, ...(lockfile ? { lockfile } : {}) };
}
