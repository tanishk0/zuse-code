import type { Pool, PoolClient } from "pg";
import { transaction } from "../db/database.js";
import { DockerSandbox } from "./docker.js";
import { dockerCommand } from "./process.js";

const minute = 60000;
const day = 1440 * minute;
const warm = new Map<string, DockerSandbox>();
const volume = (id: string) => "zuse-session1-deps-" + id;
const container = (id: string, token: string) => "zuse-session-" + id + "-" + token;

async function discard(id: string, token: string, removeDeps: boolean) {
  warm.delete(container(id, token));
  await DockerSandbox.removeSessionContainer(id, token);
  if (removeDeps) await dockerCommand(["volume", "rm", "-f", volume(id)]);
}

// The caller holds the session's advisory lock. Never reuse a failed attempt,
// another revision, or a container still owned by an earlier lease.
export class SandboxCache {
  constructor(private client: PoolClient, private host: string, private id: string, private token: string) {}

  async take(checkpoint: string, restore: () => Promise<string>) {
    const { client, host, id, token } = this;
    const row = (await client.query(`SELECT *, now()-idle_since < interval '7 days' AS fresh,
      now()-idle_since < interval '10 minutes' AS resumable FROM sandbox_cache WHERE session_id=$1 AND host=$2`, [id, host])).rows[0];
    const previous = row && container(id, row.token);
    const live = warm.get(previous);
    warm.delete(previous);
    const reuse = row?.fresh && row.checkpoint_id === checkpoint;
    if (row && !reuse) await discard(id, row.token, true);
    if (reuse && row.stage !== "cache") {
      // If the worker exits mid-rename, the old name remains tracked here
      // and the new one is covered by the run's normal lease reconciliation.
      await client.query("UPDATE sandbox_cache SET checkpoint_id=NULL WHERE session_id=$1 AND host=$2", [id, host]);
      try { await dockerCommand(["rename", previous, container(id, token)]); }
      catch { await DockerSandbox.removeSessionContainer(id, row.token); }
    }
    await client.query(`INSERT INTO sandbox_cache(session_id,host,token) VALUES($1,$2,$3)
      ON CONFLICT(session_id,host) DO UPDATE SET token=$3,checkpoint_id=NULL,stage='warm',idle_since=now()`, [id, host, token]);
    const restart = reuse && row.stage !== "cache";
    if (restart && row.stage === "warm" && row.resumable && live && await live.wake(container(id, token)).catch(() => false)) return live;
    const archive = await restore();
    if (restart) {
      try {
        // A different worker cannot inherit the original interactive pipes.
        return await DockerSandbox.restart(id, token, archive);
      } catch {
        await DockerSandbox.removeSessionContainer(id, token);
      }
    }
    return DockerSandbox.create(undefined, { sessionId: id, executionToken: token, archive, dependencyVolume: volume(id) });
  }

  async park(sandbox: DockerSandbox, checkpoint: string) {
    if (!await sandbox.cacheable()) {
      await sandbox.dispose();
      return;
    }
    const result = await this.client.query(`UPDATE sandbox_cache SET checkpoint_id=$4,idle_since=now()
      WHERE session_id=$1 AND host=$2 AND token=$3`, [this.id, this.host, this.token, checkpoint]);
    if (!result.rowCount) throw new Error("Sandbox ownership changed.");
    warm.set(sandbox.name, sandbox);
  }
}

export async function sweepSandboxes(pool: Pool, host: string, warmLimit = 2) {
  const rows = await pool.query(`SELECT c.*, s.status, s.checkpoint_id AS current,
    extract(epoch FROM now()-idle_since)*1000 AS age FROM sandbox_cache c JOIN sessions s ON s.id=c.session_id
    WHERE host=$1 AND NOT EXISTS (SELECT 1 FROM runs WHERE session_id=s.id AND status='running')
    ORDER BY idle_since DESC`, [host]);
  let retained = 0;
  for (const row of rows.rows) {
    const id = row.session_id, name = container(id, row.token);
    const drop = row.status === "deleted" || !row.checkpoint_id || row.current !== row.checkpoint_id || row.age >= 7 * day;
    const keepWarm = row.stage === "warm" && !drop && row.age < 10 * minute && retained < warmLimit;
    if (keepWarm) { retained++; continue; }
    const stage = row.age >= day ? "cache" : "stopped";
    if (!drop && (row.stage === stage || row.stage === "cache")) continue;
    const client = await pool.connect();
    try {
      await transaction(client, async () => {
        if (!(await client.query("SELECT pg_try_advisory_xact_lock(hashtextextended($1,0)) AS ok", [id])).rows[0].ok) return;
        if (!(await client.query("SELECT 1 FROM sandbox_cache WHERE session_id=$1 AND host=$2 AND token=$3", [id, host, row.token])).rowCount) return;
        warm.delete(name);
        if (drop || stage === "cache") await discard(id, row.token, drop);
        else {
          try { await dockerCommand(["stop", "-t", "1", name]); }
          catch (error) { if (!/no such container/i.test(String(error))) throw error; }
        }
        if (drop) await client.query("DELETE FROM sandbox_cache WHERE session_id=$1 AND host=$2", [id, host]);
        else await client.query("UPDATE sandbox_cache SET stage=$3 WHERE session_id=$1 AND host=$2", [id, host, stage]);
      });
    } finally { client.release(); }
  }
}
