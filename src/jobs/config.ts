// Validates Redis transport, queue isolation, worker concurrency and bounded execution leases.
export interface JobSettings {
  redisUrl: string; prefix: string; executionHost: string; concurrency: number; leaseMs: number; pollMs: number;
  lockDuration: number; stalledInterval: number;
}
export function jobSettings(env: NodeJS.ProcessEnv = process.env): JobSettings {
  const redisUrl = env.REDIS_URL;
  if (!redisUrl || !["redis:", "rediss:"].includes(new URL(redisUrl).protocol)) throw new Error("Set REDIS_URL to a redis:// or rediss:// endpoint.");
  const prefix = env.ZUSE_QUEUE_PREFIX ?? "zuse";
  const executionHost = env.ZUSE_EXECUTION_HOST ?? "local-docker";
  if (!/^[a-zA-Z0-9_-]{1,64}$/.test(prefix) || !/^[a-zA-Z0-9_-]{1,64}$/.test(executionHost)) throw new Error("Invalid queue prefix or execution host.");
  const concurrency = Number(env.ZUSE_WORKER_CONCURRENCY ?? 2);
  const leaseMs = Number(env.ZUSE_WORKER_LEASE_MS ?? 30000);
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 4) throw new Error("Worker concurrency must be 1–4.");
  if (!Number.isSafeInteger(leaseMs) || leaseMs < 5000 || leaseMs > 120000) throw new Error("Worker lease must be 5000–120000 ms.");
  return { redisUrl, prefix, executionHost, concurrency, leaseMs, pollMs: 1000, lockDuration: 30000, stalledInterval: 30000 };
}
export function redisOptions(url: string, blocking = false) {
  const endpoint = new URL(url);
  return { host: endpoint.hostname, port: Number(endpoint.port || 6379),
    username: endpoint.username ? decodeURIComponent(endpoint.username) : undefined,
    password: endpoint.password ? decodeURIComponent(endpoint.password) : undefined,
    db: Number(endpoint.pathname.slice(1) || 0), ...(endpoint.protocol === "rediss:" ? { tls: {} } : {}),
    connectTimeout: 2000, maxRetriesPerRequest: blocking ? null : 1, enableOfflineQueue: blocking };
}
