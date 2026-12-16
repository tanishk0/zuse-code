// A failed connection is ambiguous. An empty fenced UPDATE is conclusive.
// Keep raw driver errors (SQL, connection strings, etc.) out of logs and events.
export function databaseFailure(error: unknown) {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  const diagnostic = code && /^[A-Z0-9_]{3,24}$/.test(code) ? code : undefined;
  const message = error instanceof Error ? error.message : "";
  if (/timeout|timed out/i.test(message)) return { reason: diagnostic ?? "database timeout", retry: true };
  if (/connection (terminated|closed|ended)/i.test(message)) return { reason: diagnostic ?? "connection interrupted", retry: true };
  const retry = /^(08[A-Z0-9]{3}|40001|40P01|55P03|57014|57P0[123]|53300|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EPIPE|EAI_AGAIN)$/.test(diagnostic ?? "");
  return { reason: diagnostic ?? "database operation failed", retry };
}

interface LeaseOptions {
  leaseMs: number;
  claimedAt: number;
  assertOwned(): void;
  renew(): Promise<{ cancel_requested: boolean } | undefined>;
  cancel(): void;
  lose(reason: string): void;
  notice(message: string): void;
}

export function monitorLease(options: LeaseOptions) {
  let stopped = false, pending = false;
  let lastError: string | undefined;
  let deadline = options.claimedAt + options.leaseMs;
  let watchdog: NodeJS.Timeout;
  const timer = setInterval(poll, 500);
  function stop() {
    stopped = true;
    clearInterval(timer);
    clearTimeout(watchdog);
  }
  function lose(reason: string) {
    if (stopped) return;
    stop();
    options.lose(reason);
  }
  function expire() {
    lose("Worker lease renewal deadline reached" + (lastError ? " after " + lastError : "") + ".");
  }
  function arm() {
    clearTimeout(watchdog);
    const remaining = deadline - performance.now();
    if (remaining <= 0) return expire();
    watchdog = setTimeout(expire, Math.ceil(remaining));
  }
  async function poll() {
    if (stopped) return;
    const started = performance.now();
    if (started >= deadline) return expire();
    try { options.assertOwned(); }
    catch { return lose("Worker lost the session database lock."); }
    if (pending) return;
    pending = true;
    try {
      const row = await options.renew();
      if (stopped) return;
      if (!row) return lose("Database rejected the execution lease renewal.");
      if (performance.now() >= deadline) return expire();
      // Do not count time spent awaiting PostgreSQL as extra lease time.
      deadline = started + options.leaseMs;
      if (lastError) options.notice("Worker lease renewal recovered.");
      lastError = undefined;
      arm();
      if (row.cancel_requested) options.cancel();
    } catch (error) {
      if (stopped) return;
      const { reason, retry } = databaseFailure(error);
      if (!retry) return lose("Worker lease renewal failed (" + reason + ").");
      if (!lastError) options.notice("Temporary worker lease renewal failure (" + reason + "). Retrying within the current lease.");
      lastError = reason;
    } finally { pending = false; }
  }
  arm();
  return stop;
}
