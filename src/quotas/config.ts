// Defines configurable token, compute, provider, concurrency and workspace budgets for trusted execution.
export function quotaSettings(env: NodeJS.ProcessEnv = process.env) {
  const integer = (key: string, fallback: number) => {
    const value = Number(env[key] ?? fallback);
    if (!Number.isSafeInteger(value) || value < 1 || value > 2_000_000_000) throw new Error(`${key} must be an integer between 1 and 2000000000.`);
    return value;
  };
  return {
    weeklyTokens: integer("ZUSE_WEEKLY_TOKENS", 500000), hourlyTokens: integer("ZUSE_HOURLY_TOKENS", 50000),
    providerRpm: integer("ZUSE_PROVIDER_RPM", 30), providerConcurrency: integer("ZUSE_PROVIDER_CONCURRENCY", 2),
    requestTimeoutMs: integer("ZUSE_MODEL_REQUEST_TIMEOUT_MS", 60000),
    activeRuns: integer("ZUSE_USER_ACTIVE_RUNS", 1), globalRuns: integer("ZUSE_GLOBAL_SANDBOXES", 4),
    runMs: integer("ZUSE_MAX_RUN_MS", 120000), hourlyComputeMs: integer("ZUSE_HOURLY_COMPUTE_MS", 900000),
    dailyComputeMs: integer("ZUSE_DAILY_COMPUTE_MS", 3600000),
    savedWorkspaces: integer("ZUSE_SAVED_WORKSPACES", 20), storageBytes: integer("ZUSE_STORAGE_BYTES", 1073741824),
    reviewBuilds: integer("ZUSE_REVIEW_HOURLY_LIMIT", 20), publishApprovals: integer("ZUSE_PUBLISH_HOURLY_LIMIT", 20),
    publishRetries: integer("ZUSE_PUBLISH_MAX_RETRIES", 5),
  };
}
export type QuotaSettings = ReturnType<typeof quotaSettings>;
