// Admission runs in the Harbor controller and persists across Node processes and resumed jobs.
import { readFile, mkdir, writeFile, rename } from "node:fs/promises";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import lockfile from "proper-lockfile";

export class RequestLimiter {
  constructor(readonly path: string, readonly rpm = 30, readonly windowMs = 60_000) {
    if (!Number.isSafeInteger(rpm) || rpm < 1 || rpm >= 40) throw new Error("Eval RPM must be between 1 and 39 (provider cap: 40).");
  }

  async acquire(signal?: AbortSignal): Promise<number> {
    const started = Date.now();
    await mkdir(dirname(this.path), { recursive: true });
    while (true) {
      signal?.throwIfAborted();
      const release = await lockfile.lock(this.path, { realpath: false, stale: 30_000,
        retries: { retries: 120, minTimeout: 25, maxTimeout: 100 } });
      let wait = 0;
      try {
        let state: { starts: number[]; blockedUntil: number } = { starts: [], blockedUntil: 0 };
        try { state = JSON.parse(await readFile(this.path, "utf8")); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
        if (!Array.isArray(state.starts) || !state.starts.every(Number.isFinite) || !Number.isFinite(state.blockedUntil))
          throw new Error("Invalid persisted request limiter state.");
        const now = Date.now();
        state.starts = state.starts.filter((at) => at > now - this.windowMs);
        wait = Math.max(0, state.blockedUntil - now,
          state.starts.length >= this.rpm ? state.starts[0]! + this.windowMs + 10 - now : 0);
        if (!wait) {
          signal?.throwIfAborted();
          state.starts.push(now);
          await this.save(state);
        }
      } finally { await release(); }
      if (!wait) return Date.now() - started;
      await delay(Math.min(wait, 1000), undefined, { signal });
    }
  }

  async defer(retryAfter: string | null): Promise<void> {
    const value = retryAfter?.trim();
    const seconds = value ? Number(value) : NaN;
    const parsed = Number.isFinite(seconds) ? Date.now() + Math.max(0, seconds) * 1000 : Date.parse(value ?? "");
    const until = Number.isFinite(parsed) ? Math.max(Date.now(), parsed) : Date.now() + 60_000;
    const release = await lockfile.lock(this.path, { realpath: false, retries: 20 });
    try {
      const state = JSON.parse(await readFile(this.path, "utf8")) as { starts: number[]; blockedUntil: number };
      state.blockedUntil = Math.max(state.blockedUntil, until);
      await this.save(state);
    } finally { await release(); }
  }

  private async save(state: { starts: number[]; blockedUntil: number }) {
    const temporary = `${this.path}.${process.pid}.tmp`;
    await writeFile(temporary, JSON.stringify(state), { mode: 0o600 });
    await rename(temporary, this.path);
  }
}
