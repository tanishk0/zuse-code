// Defines trusted web-service limits and derives infrastructure hosts that web tools must never contact.
export function webSettings(env: NodeJS.ProcessEnv = process.env) {
  const integer = (name: string, fallback: number, max: number) => {
    const value = Number(env[name] ?? fallback);
    if (!Number.isSafeInteger(value) || value < 1 || value > max) throw new Error(`${name} is outside its supported range.`);
    return value;
  };
  const blockedHosts = new Set(["localhost", "metadata.google.internal", "instance-data", "api.search.brave.com", "api.tavily.com"]);
  for (const name of ["DATABASE_URL", "REDIS_URL", "ZUSE_S3_ENDPOINT", "ZUSE_PUBLIC_ORIGIN", "ZUSE_BASE_URL"])
    if (env[name]) blockedHosts.add(new URL(env[name]!).hostname.replace(/^\[|\]$/g, "").toLowerCase());
  for (const host of (env.ZUSE_WEB_BLOCKED_HOSTS ?? "").split(",").filter(Boolean)) blockedHosts.add(host.trim().toLowerCase());
  const braveKey = env.ZUSE_BRAVE_SEARCH_API_KEY?.trim();
  const tavilyKey = env.ZUSE_TAVILY_API_KEY?.trim();
  const assetHosts = (env.ZUSE_ASSET_HOSTS ?? "").split(",").map(host => host.trim().toLowerCase()).filter(Boolean);
  const mode = env.ZUSE_SANDBOX_NETWORK ?? "developer";
  if (!["offline", "developer", "custom"].includes(mode)) throw new Error("ZUSE_SANDBOX_NETWORK must be offline, developer or custom.");
  const extra = (env.ZUSE_SANDBOX_HTTPS_HOSTS ?? "").split(",").map(host => host.trim().toLowerCase()).filter(Boolean);
  if (extra.length > 64 || extra.some(host => host.length > 253 || !/^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/.test(host)))
    throw new Error("ZUSE_SANDBOX_HTTPS_HOSTS requires up to 64 exact hostnames.");
  const sandboxHosts = mode === "offline" ? [] : [...new Set(mode === "developer" ? ["registry.npmjs.org", ...extra] : extra)];
  return { assetHosts, sandboxHosts, searchKey: braveKey || tavilyKey, searchProvider: braveKey || !tavilyKey ? "brave" : "tavily", blockedHosts: [...blockedHosts],
    timeoutMs: integer("ZUSE_WEB_TIMEOUT_MS", 10000, 30000), maxBytes: integer("ZUSE_WEB_MAX_BYTES", 2097152, 4194304),
    maxChars: integer("ZUSE_WEB_MAX_CHARS", 12000, 24000), hourlyRequests: integer("ZUSE_WEB_HOURLY_REQUESTS", 60, 10000),
    perRunRequests: integer("ZUSE_WEB_RUN_REQUESTS", 30, 100),
    packageRequests: integer("ZUSE_PACKAGE_RUN_REQUESTS", 5000, 100000),
    packageBytes: integer("ZUSE_PACKAGE_MAX_MIB", 250, 1024) * 1024 ** 2,
    packageRunBytes: integer("ZUSE_PACKAGE_RUN_MIB", 2048, 32768) * 1024 ** 2,
    globalRpm: integer("ZUSE_WEB_GLOBAL_RPM", 30, 10000) };
}
export type WebSettings = ReturnType<typeof webSettings>;
