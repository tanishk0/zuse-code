// Defines token, provider, concurrency and storage budgets; active work has no elapsed-time quota.
export function quotaSettings(env: NodeJS.ProcessEnv = process.env) {
  const integer = (key: string, fallback: number, max = 2_000_000_000) => {
    const value = Number(env[key] ?? fallback);
    if (!Number.isSafeInteger(value) || value < 1 || value > max) throw new Error(`${key} must be an integer between 1 and ${max}.`);
    return value;
  };
  return {
    weeklyTokens: integer("ZUSE_WEEKLY_TOKENS", 500000), hourlyTokens: integer("ZUSE_HOURLY_TOKENS", 50000),
    providerRpm: integer("ZUSE_PROVIDER_RPM", 30), providerConcurrency: integer("ZUSE_PROVIDER_CONCURRENCY", 2),
    subagents: integer("ZUSE_MAX_SUBAGENTS", 5),
    requestIdleTimeoutMs: integer("ZUSE_MODEL_IDLE_TIMEOUT_MS", 120000),
    activeRuns: integer("ZUSE_USER_ACTIVE_RUNS", 1), globalRuns: integer("ZUSE_GLOBAL_SANDBOXES", 4),
    savedWorkspaces: integer("ZUSE_SAVED_WORKSPACES", 20), storageBytes: integer("ZUSE_STORAGE_BYTES", 10 * 1024 ** 3, Number.MAX_SAFE_INTEGER),
    retainedCheckpoints: integer("ZUSE_RETAINED_CHECKPOINTS", 20),
    reviewBuilds: integer("ZUSE_REVIEW_HOURLY_LIMIT", 20), publishApprovals: integer("ZUSE_PUBLISH_HOURLY_LIMIT", 20),
    publishRetries: integer("ZUSE_PUBLISH_MAX_RETRIES", 5),
  };
}
export type QuotaSettings = ReturnType<typeof quotaSettings>;
