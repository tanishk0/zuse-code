// Backfills quota sizes for pre-quota S3 objects without removing conservative reservations for uncertain uploads.
import type { Pool, PoolClient } from "pg";
import { transaction } from "../db/database.js";
import type { ObjectStorage } from "../storage/s3.js";
import { lockQuota } from "./budgets.js";

export async function inventorySession(client: PoolClient, objects: ObjectStorage, id: string) {
  const inventory = await objects.inventorySession(id);
  if (!inventory.length) return 0;
  return transaction(client, async () => {
    await lockQuota(client);
    const result = await client.query(`INSERT INTO stored_objects(object_key,owner_id,session_id,bytes)
      SELECT item.key,s.owner_id,s.id,item.bytes FROM sessions s,
        jsonb_to_recordset($2::jsonb) AS item(key text,bytes bigint)
      WHERE s.id=$1 AND s.status!='deleted' ON CONFLICT(object_key) DO NOTHING`, [id, JSON.stringify(inventory)]);
    return result.rowCount ?? 0;
  });
}

export async function inventoryStorage(pool: Pool, objects: ObjectStorage) {
  const sessions = (await pool.query("SELECT id FROM sessions WHERE status!='deleted'")).rows;
  let added = 0;
  for (const session of sessions) {
    const client = await pool.connect();
    try {
      added += await inventorySession(client, objects, session.id);
    } finally { client.release(); }
  }
  return added;
}
