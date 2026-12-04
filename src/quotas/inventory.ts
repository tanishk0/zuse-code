// Backfills quota sizes for pre-quota S3 objects without removing conservative reservations for uncertain uploads.
import type { Pool } from "pg";
import { transaction } from "../db/database.js";
import type { ObjectStorage } from "../storage/s3.js";
import { lockQuota } from "./budgets.js";

export async function inventoryStorage(pool: Pool, objects: ObjectStorage) {
  const sessions = (await pool.query("SELECT id,owner_id FROM sessions")).rows;
  let added = 0;
  for (const session of sessions) {
    const inventory = await objects.inventorySession(session.id);
    const client = await pool.connect();
    try {
      await transaction(client, async () => {
        await lockQuota(client);
        for (const object of inventory) {
          const result = await client.query(`INSERT INTO stored_objects(object_key,owner_id,session_id,bytes)
            VALUES($1,$2,$3,$4) ON CONFLICT(object_key) DO NOTHING`, [object.key, session.owner_id, session.id, object.bytes]);
          added += result.rowCount ?? 0;
        }
      });
    } finally { client.release(); }
  }
  return added;
}
