import { transaction } from "../db/database.js";
import { HttpError, type Repository } from "../db/repository.js";
import { quotaSettings } from "../quotas/config.js";
import { inventorySession } from "../quotas/inventory.js";
import { PostgresSessionStore } from "../sessions/postgres-store.js";
import type { ObjectStorage } from "./s3.js";

// Both paths hold the same session lock as uploads and restores. Keep charging bytes
// until S3 confirms removal. Repeating a delete after a crash is safe.
export async function finishDeletion(store: PostgresSessionStore) {
  const { client, objects, state: { id } } = store;
  await objects.removeSession(id);
  await transaction(client, async () => {
    await client.query("DELETE FROM stored_objects WHERE session_id=$1", [id]);
    await client.query("DELETE FROM session_entries WHERE session_id=$1", [id]);
    await client.query("UPDATE sessions SET cleanup_completed_at=now() WHERE id=$1 AND status='deleted'", [id]);
  });
}

async function prune(store: PostgresSessionStore) {
  const { client, objects, state: { id } } = store;
  await inventorySession(client, objects, id);
  // Delete metadata first. The ledger remains a durable list of objects to reclaim.
  await client.query(`WITH RECURSIVE roots AS (
    (SELECT id FROM checkpoints WHERE session_id=$1 ORDER BY created_at DESC,id DESC LIMIT $2)
    UNION (SELECT id FROM checkpoints WHERE session_id=$1 ORDER BY created_at,id LIMIT 1)
    UNION SELECT checkpoint_id FROM sessions WHERE id=$1
    UNION SELECT checkpoint_id FROM reviews WHERE session_id=$1
    UNION SELECT q.checkpoint_id FROM user_questions q JOIN runs r ON r.id=q.run_id WHERE r.session_id=$1
  ), keep(id) AS (
    SELECT id FROM roots
    UNION SELECT c.parent_id FROM checkpoints c JOIN keep k ON c.id=k.id WHERE c.parent_id IS NOT NULL
  )
  DELETE FROM checkpoints c WHERE session_id=$1 AND NOT EXISTS (SELECT 1 FROM keep WHERE id=c.id)`,
    [id, quotaSettings().retainedCheckpoints]);

  await client.query(`WITH RECURSIVE heads AS (
    SELECT COALESCE(history_head,history_hash) AS head FROM checkpoints WHERE session_id=$1 AND history_key IS NULL
    UNION SELECT COALESCE(history_head,history_hash) FROM runs WHERE session_id=$1 AND history_key IS NULL
  ), keep AS (
    SELECT head FROM heads UNION SELECT e.parent FROM session_entries e JOIN keep k ON e.head=k.head WHERE e.session_id=$1
  ) DELETE FROM session_entries e WHERE session_id=$1 AND NOT EXISTS (SELECT 1 FROM keep WHERE head=e.head)`, [id]);

  const stale = await client.query(`SELECT object_key FROM stored_objects o
    WHERE session_id=$1 AND created_at < now()-interval '1 hour'
      AND (starts_with(object_key,$2 || 'runs/') OR starts_with(object_key,$2 || 'checkpoints/') OR starts_with(object_key,$2 || 'reviews/'))
      AND NOT EXISTS (SELECT 1 FROM checkpoints WHERE session_id=$1 AND object_key IN (workspace_key,history_key))
      AND NOT EXISTS (SELECT 1 FROM runs WHERE session_id=$1 AND history_key=object_key)
      AND NOT EXISTS (SELECT 1 FROM reviews WHERE session_id=$1 AND artifact_key=object_key)
    ORDER BY created_at LIMIT 1000`, [id, `sessions/${id}/`]);
  if (!stale.rowCount) return;
  const keys = stale.rows.map(row => row.object_key);
  await objects.remove(keys);
  await client.query("DELETE FROM stored_objects WHERE session_id=$1 AND object_key=ANY($2)", [id, keys]);
}

export async function cleanStorage(repository: Repository, objects: ObjectStorage, notice: (message: string) => void) {
  const due = await repository.pool.query(`SELECT id,owner_id FROM sessions WHERE
    (status='deleted' AND cleanup_completed_at IS NULL) OR
    (status IN ('ready','failed') AND updated_at < now()-interval '1 minute'
      AND (storage_checked_at IS NULL OR storage_checked_at < now()-interval '5 minutes'))
    ORDER BY (status='deleted') DESC, storage_checked_at NULLS FIRST, id LIMIT 16`);
  for (const row of due.rows) {
    let store: PostgresSessionStore | undefined;
    try {
      store = await PostgresSessionStore.open(repository, objects, row.id, row.owner_id, true);
      const session = await store.client.query("UPDATE sessions SET storage_checked_at=now() WHERE id=$1 RETURNING status", [row.id]);
      if (session.rows[0].status === "deleted") await finishDeletion(store);
      else await prune(store);
    } catch (error) {
      if (!(error instanceof HttpError && error.statusCode === 409)) notice("Storage cleanup incomplete. Will retry.");
    } finally { await store?.close(); }
  }
}
